import type { PoolClient } from 'pg';

import { pool } from '@/db/pool.js';
import { logger } from '@/lib/logger.js';

import type {
  ChatConversation,
  ChatMessage,
  QuotedMessagePreview,
  SenderType,
} from './chat.types.js';

/**
 * SQL condition: message `alias` was not deleted "for me" by the user in
 * parameter `param`. Same table as dr.narendran.backend, so a message hidden
 * in the mobile app is hidden here too, and the other way round.
 */
export function notDeletedFor(alias: string, param: number): string {
  return `NOT EXISTS (
    SELECT 1 FROM chat_message_user_deletions del
    WHERE del.message_id = ${alias}.id AND del.user_id = $${param}::uuid
  )`;
}

/** Joins as `m` the latest message of conversation `c` that the user can still see. */
export function lastVisibleMessageJoin(param: number): string {
  return `LEFT JOIN LATERAL (
    SELECT lm.message, lm.sent_at,
           CASE WHEN lm.is_deleted THEN 'TEXT' ELSE lm.message_type END AS message_type
    FROM chat_messages lm
    WHERE lm.conversation_id = c.id AND ${notDeletedFor('lm', param)}
    ORDER BY lm.created_at DESC, lm.id DESC
    LIMIT 1
  ) m ON TRUE`;
}

let tablesInitialized = false;
/** The initialization in progress, shared by concurrent first callers. */
let tablesInitializing: Promise<void> | null = null;

/**
 * Creates the chat tables if needed. Deployments get them from migration
 * 1804200000000_create-chat-tables; keep the two in step. Every query on them must await this
 * first. Rejects when the tables could not be created and do not exist.
 */
export async function ensureChatTables(): Promise<void> {
  if (tablesInitialized) return;
  tablesInitializing ??= initializeChatTables().finally(() => {
    tablesInitializing = null;
  });
  return tablesInitializing;
}

async function chatTablesExist(client: PoolClient): Promise<boolean> {
  const { rows } = await client.query<{ ready: boolean }>(
    `SELECT to_regclass('chat_conversations') IS NOT NULL
        AND to_regclass('chat_messages') IS NOT NULL
        AND to_regclass('chat_message_user_deletions') IS NOT NULL AS ready`,
  );
  return rows[0]?.ready === true;
}

async function initializeChatTables(): Promise<void> {
  const client = await pool.connect();
  try {
    try {
      await client.query(`
      CREATE TABLE IF NOT EXISTS chat_conversations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        patient_id UUID NOT NULL,
        doctor_id UUID NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
        last_message_id UUID,
        last_message_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT uq_chat_conversation_patient_doctor UNIQUE (patient_id, doctor_id)
      );

      CREATE TABLE IF NOT EXISTS chat_messages (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id UUID NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
        sender_id UUID NOT NULL,
        sender_type VARCHAR(16) NOT NULL CHECK (sender_type IN ('PATIENT', 'DOCTOR')),
        message_type VARCHAR(32) NOT NULL DEFAULT 'TEXT',
        message TEXT NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'SENT' CHECK (status IN ('SENT', 'DELIVERED', 'READ')),
        sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        delivered_at TIMESTAMPTZ,
        read_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_chat_conversations_patient_id ON chat_conversations(patient_id);
      CREATE INDEX IF NOT EXISTS idx_chat_conversations_doctor_id ON chat_conversations(doctor_id);
      CREATE INDEX IF NOT EXISTS idx_chat_messages_conv_created ON chat_messages(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_chat_messages_sender_id ON chat_messages(sender_id);

      ALTER TABLE chat_messages
        ADD COLUMN IF NOT EXISTS attachment_url TEXT,
        ADD COLUMN IF NOT EXISTS attachment_name VARCHAR(255),
        ADD COLUMN IF NOT EXISTS attachment_type VARCHAR(64),
        ADD COLUMN IF NOT EXISTS attachment_size BIGINT,
        ADD COLUMN IF NOT EXISTS storage_key TEXT,
        ADD COLUMN IF NOT EXISTS duration NUMERIC,
        ADD COLUMN IF NOT EXISTS reply_to_message_id UUID REFERENCES chat_messages(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

      CREATE INDEX IF NOT EXISTS idx_chat_messages_reply_to_id ON chat_messages(reply_to_message_id);

      CREATE TABLE IF NOT EXISTS chat_message_user_deletions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        message_id UUID NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
        user_id UUID NOT NULL,
        deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT uq_chat_message_user_deletions UNIQUE (message_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_chat_msg_user_del_user ON chat_message_user_deletions(user_id, message_id);
    `);
    } catch (err) {
      // The DDL can fail although the tables are there (a database role
      // without CREATE/ALTER rights, or another process creating them at the
      // same moment). Carry on only if all of them really exist.
      if (!(await chatTablesExist(client))) throw err;
      logger.warn({ err }, '[Chat] Table initialization failed; using the existing chat tables');
    }
    tablesInitialized = true;
  } finally {
    client.release();
  }
}

export async function findConversationById(
  id: string,
): Promise<ChatConversation | null> {
  await ensureChatTables();
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT c.*,
              c.id as conversation_id,
              m.message as last_message,
              m.sent_at as last_message_at,
              COALESCE(p.name, pp.full_name, au_p.username, mau_p.name, u.username, 'Patient') as patient_name,
              COALESCE(p.phone, usr.mobile_number, u.username, '') as patient_phone,
              COALESCE(p.profile_image_url, pp.profile_image_url, '') as patient_profile_image,
              COALESCE(p.profile_image_url, pp.profile_image_url, '') as patient_avatar,
              COALESCE(d.name, dp.full_name, au_d.username, mau_d.name, u_d.username, 'Doctor') as doctor_name,
              COALESCE(d.specialization, dp.specialty, au_d.role, mau_d.role, 'General Medicine') as specialization,
              COALESCE(au_p.role, mau_p.role, 'PATIENT') as patient_role,
              COALESCE(au_d.role, mau_d.role, 'DOCTOR') as doctor_role,
              COALESCE(d.profile_image_url, dp.profile_image_url, '') as doctor_profile_image,
              COALESCE(d.profile_image_url, dp.profile_image_url, '') as doctor_avatar
       FROM chat_conversations c
       LEFT JOIN chat_messages m ON c.last_message_id = m.id
       LEFT JOIN patients p ON (c.patient_id = p.id OR c.patient_id = p.user_account_id OR (p.user_id IS NOT NULL AND c.patient_id = p.user_id))
       LEFT JOIN patient_profiles pp ON (p.user_account_id IS NOT NULL AND pp.user_id = p.user_account_id) OR (c.patient_id = pp.user_id)
       LEFT JOIN user_accounts u ON (p.user_account_id = u.id OR c.patient_id = u.id)
       LEFT JOIN users usr ON (c.patient_id = usr.id OR (p.user_id IS NOT NULL AND p.user_id = usr.id))
       LEFT JOIN admin_users au_p ON (c.patient_id = au_p.id)
       LEFT JOIN master_admin_users mau_p ON (c.patient_id = mau_p.id)
       LEFT JOIN tenant_admin_master_login tau_p ON (c.patient_id = tau_p.id)
       LEFT JOIN doctors d ON (c.doctor_id = d.id OR c.doctor_id = d.user_account_id)
       LEFT JOIN doctor_profiles dp ON (d.user_account_id IS NOT NULL AND dp.user_id = d.user_account_id) OR (c.doctor_id = dp.user_id)
       LEFT JOIN user_accounts u_d ON (d.user_account_id = u_d.id OR c.doctor_id = u_d.id)
       LEFT JOIN admin_users au_d ON (c.doctor_id = au_d.id)
       LEFT JOIN master_admin_users mau_d ON (c.doctor_id = mau_d.id)
       LEFT JOIN tenant_admin_master_login tau_d ON (c.doctor_id = tau_d.id)
       WHERE c.id = $1`,
      [id],
    );
    return rows[0] || null;
  } finally {
    client.release();
  }
}

export async function findConversationByParticipants(
  participantA: string | string[],
  participantB: string | string[],
): Promise<ChatConversation | null> {
  await ensureChatTables();
  const client = await pool.connect();
  const idsA = Array.isArray(participantA) ? participantA : [participantA];
  const idsB = Array.isArray(participantB) ? participantB : [participantB];

  try {
    const { rows } = await client.query(
      `SELECT c.*,
              c.id as conversation_id,
              m.message as last_message,
              m.sent_at as last_message_at
       FROM chat_conversations c
       LEFT JOIN chat_messages m ON c.last_message_id = m.id
       WHERE (
         (
           (c.patient_id = ANY($1::uuid[]) OR c.patient_id IN (
             SELECT p.id FROM patients p WHERE p.user_account_id = ANY($1::uuid[]) OR p.id = ANY($1::uuid[]) OR (p.user_id IS NOT NULL AND p.user_id = ANY($1::uuid[]))
           ) OR c.patient_id IN (
             SELECT d.id FROM doctors d WHERE d.user_account_id = ANY($1::uuid[]) OR d.id = ANY($1::uuid[])
           ))
           AND
           (c.doctor_id = ANY($2::uuid[]) OR c.doctor_id IN (
             SELECT d.id FROM doctors d WHERE d.user_account_id = ANY($2::uuid[]) OR d.id = ANY($2::uuid[])
           ) OR c.doctor_id IN (
             SELECT p.id FROM patients p WHERE p.user_account_id = ANY($2::uuid[]) OR p.id = ANY($2::uuid[]) OR (p.user_id IS NOT NULL AND p.user_id = ANY($2::uuid[]))
           ))
         )
         OR
         (
           (c.patient_id = ANY($2::uuid[]) OR c.patient_id IN (
             SELECT p.id FROM patients p WHERE p.user_account_id = ANY($2::uuid[]) OR p.id = ANY($2::uuid[]) OR (p.user_id IS NOT NULL AND p.user_id = ANY($2::uuid[]))
           ) OR c.patient_id IN (
             SELECT d.id FROM doctors d WHERE d.user_account_id = ANY($2::uuid[]) OR d.id = ANY($2::uuid[])
           ))
           AND
           (c.doctor_id = ANY($1::uuid[]) OR c.doctor_id IN (
             SELECT d.id FROM doctors d WHERE d.user_account_id = ANY($1::uuid[]) OR d.id = ANY($1::uuid[])
           ) OR c.doctor_id IN (
             SELECT p.id FROM patients p WHERE p.user_account_id = ANY($1::uuid[]) OR p.id = ANY($1::uuid[]) OR (p.user_id IS NOT NULL AND p.user_id = ANY($1::uuid[]))
           ))
         )
       )
       -- Same choice as chatContacts and the app backend: the conversation
       -- with the latest message, so every app reuses the same one.
       ORDER BY c.last_message_at DESC NULLS LAST, c.created_at ASC, c.id ASC
       LIMIT 1`,
      [idsA, idsB],
    );
    return rows[0] || null;
  } finally {
    client.release();
  }
}

export async function findConversationByPatientDoctor(
  patientIdOrIds: string | string[],
  doctorIdOrIds: string | string[],
): Promise<ChatConversation | null> {
  const conv = await findConversationByParticipants(patientIdOrIds, doctorIdOrIds);
  if (!conv) return null;

  const client = await pool.connect();
  try {
    const { rows: countRows } = await client.query(
      `SELECT COUNT(*)::int as unread_count
       FROM chat_messages
       WHERE conversation_id = $1 AND sender_type = 'DOCTOR' AND status != 'READ'
         AND is_deleted IS NOT TRUE`,
      [conv.id],
    );
    return {
      ...conv,
      unread_count: countRows[0]?.unread_count || 0,
    };
  } finally {
    client.release();
  }
}

export async function createConversation(
  patientId: string,
  doctorId: string,
): Promise<ChatConversation> {
  await ensureChatTables();
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `INSERT INTO chat_conversations (patient_id, doctor_id, status, created_at, updated_at)
       VALUES ($1, $2, 'ACTIVE', NOW(), NOW())
       ON CONFLICT (patient_id, doctor_id) DO UPDATE 
       SET updated_at = NOW()
       RETURNING *`,
      [patientId, doctorId],
    );
    return rows[0];
  } finally {
    client.release();
  }
}

export async function getConversationsForPatient(
  patientIdOrIds: string | string[],
): Promise<ChatConversation[]> {
  await ensureChatTables();
  const client = await pool.connect();
  const patientIds = Array.isArray(patientIdOrIds) ? patientIdOrIds : [patientIdOrIds];

  try {
    const { rows } = await client.query(
      `SELECT c.id,
              c.id as conversation_id,
              c.patient_id,
              c.doctor_id,
              c.status,
              c.last_message_id,
              c.last_message_at,
              c.created_at,
              c.updated_at,
              m.message as last_message,
              COALESCE(d.name, dp.full_name, 'Doctor') as doctor_name,
              COALESCE(d.specialization, dp.specialty, 'General Medicine') as specialization,
              COALESCE(d.profile_image_url, dp.profile_image_url, '') as doctor_avatar,
              COALESCE(d.profile_image_url, dp.profile_image_url, '') as doctor_profile_image,
              COALESCE(d.profile_image_url, dp.profile_image_url, '') as profile_image_url,
              COALESCE(
                (
                  SELECT COUNT(*)::int
                  FROM chat_messages unread_m
                  WHERE unread_m.conversation_id = c.id
                    AND unread_m.sender_type = 'DOCTOR'
                    AND unread_m.status != 'READ'
                    AND unread_m.is_deleted IS NOT TRUE
                ),
                0
              ) as unread_count
       FROM chat_conversations c
       LEFT JOIN chat_messages m ON c.last_message_id = m.id
       LEFT JOIN doctors d ON (c.doctor_id = d.id OR c.doctor_id = d.user_account_id)
       LEFT JOIN doctor_profiles dp ON (d.user_account_id IS NOT NULL AND dp.user_id = d.user_account_id) OR (c.doctor_id = dp.user_id)
       WHERE c.patient_id = ANY($1::uuid[])
          OR c.patient_id IN (
            SELECT p.id FROM patients p
            WHERE p.user_account_id = ANY($1::uuid[]) OR p.id = ANY($1::uuid[]) OR (p.user_id IS NOT NULL AND p.user_id = ANY($1::uuid[]))
          )
          OR c.patient_id IN (
            SELECT pp.user_id FROM patient_profiles pp WHERE pp.user_id = ANY($1::uuid[])
          )
       ORDER BY COALESCE(c.last_message_at, c.created_at) DESC`,
      [patientIds],
    );
    return rows;
  } finally {
    client.release();
  }
}

export async function getConversationsForDoctor(
  doctorIdOrIds: string | string[],
): Promise<ChatConversation[]> {
  await ensureChatTables();
  const client = await pool.connect();
  const doctorIds = Array.isArray(doctorIdOrIds) ? doctorIdOrIds : [doctorIdOrIds];

  try {
    const { rows } = await client.query(
      `SELECT c.id,
              c.id as conversation_id,
              c.patient_id,
              c.doctor_id,
              c.status,
              c.last_message_id,
              c.last_message_at,
              c.created_at,
              c.updated_at,
              m.message as last_message,
              COALESCE(p.name, pp.full_name, 'Patient') as patient_name,
              COALESCE(p.phone, usr.mobile_number, u.username, '') as patient_phone,
              COALESCE(p.profile_image_url, pp.profile_image_url, '') as patient_profile_image,
              COALESCE(p.profile_image_url, pp.profile_image_url, '') as patient_avatar,
              COALESCE(p.profile_image_url, pp.profile_image_url, '') as profile_image_url,
              COALESCE(
                (
                  SELECT COUNT(*)::int
                  FROM chat_messages unread_m
                  WHERE unread_m.conversation_id = c.id
                    AND unread_m.sender_type = 'PATIENT'
                    AND unread_m.status != 'READ'
                    AND unread_m.is_deleted IS NOT TRUE
                ),
                0
              ) as unread_count
       FROM chat_conversations c
       LEFT JOIN chat_messages m ON c.last_message_id = m.id
       LEFT JOIN patients p ON (c.patient_id = p.id OR c.patient_id = p.user_account_id OR (p.user_id IS NOT NULL AND c.patient_id = p.user_id))
       LEFT JOIN patient_profiles pp ON (p.user_account_id IS NOT NULL AND pp.user_id = p.user_account_id) OR (c.patient_id = pp.user_id)
       LEFT JOIN user_accounts u ON (p.user_account_id = u.id OR c.patient_id = u.id)
       LEFT JOIN users usr ON (c.patient_id = usr.id OR (p.user_id IS NOT NULL AND p.user_id = usr.id))
       WHERE c.doctor_id = ANY($1::uuid[])
          OR c.doctor_id IN (
            SELECT d.id FROM doctors d
            WHERE d.user_account_id = ANY($1::uuid[]) OR d.id = ANY($1::uuid[])
          )
          OR c.doctor_id IN (
            SELECT dp.user_id FROM doctor_profiles dp WHERE dp.user_id = ANY($1::uuid[])
          )
       ORDER BY COALESCE(c.last_message_at, c.created_at) DESC`,
      [doctorIds],
    );
    return rows;
  } finally {
    client.release();
  }
}

export async function saveMessage(
  conversationId: string,
  senderId: string,
  senderType: SenderType,
  messageText: string,
  messageType = 'TEXT',
  attachmentData?: {
    attachmentUrl?: string | null;
    attachmentName?: string | null;
    attachmentType?: string | null;
    attachmentSize?: number | null;
    storageKey?: string | null;
    duration?: number | null;
  },
  replyToMessageId?: string | null,
): Promise<ChatMessage> {
  await ensureChatTables();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    let validatedReplyToId: string | null = null;
    let replyToPreview: QuotedMessagePreview | null = null;

    if (replyToMessageId) {
      const { rows: checkRows } = await client.query(
        `SELECT m.id, m.sender_type, m.sender_id, m.message, m.message_type,
                m.attachment_url, m.attachment_name, m.attachment_type,
                COALESCE(p.name, pp.full_name, d.name, dp.full_name) as sender_name
         FROM chat_messages m
         LEFT JOIN patients p ON (m.sender_id = p.id OR m.sender_id = p.user_account_id)
         LEFT JOIN patient_profiles pp ON (p.user_account_id IS NOT NULL AND pp.user_id = p.user_account_id) OR (m.sender_id = pp.user_id)
         LEFT JOIN doctors d ON (m.sender_id = d.id OR m.sender_id = d.user_account_id)
         LEFT JOIN doctor_profiles dp ON (d.user_account_id IS NOT NULL AND dp.user_id = d.user_account_id) OR (m.sender_id = dp.user_id)
         WHERE m.id = $1 AND m.conversation_id = $2
         LIMIT 1`,
        [replyToMessageId, conversationId],
      );

      if (checkRows.length > 0) {
        const pr = checkRows[0];
        validatedReplyToId = pr.id;
        replyToPreview = {
          id: pr.id,
          sender_type: pr.sender_type,
          senderType: pr.sender_type,
          sender_id: pr.sender_id,
          senderId: pr.sender_id,
          sender_name: pr.sender_name || (pr.sender_type === 'DOCTOR' ? 'Doctor' : 'Patient'),
          senderName: pr.sender_name || (pr.sender_type === 'DOCTOR' ? 'Doctor' : 'Patient'),
          message: pr.message,
          content: pr.message,
          message_type: pr.message_type,
          messageType: pr.message_type,
          attachment_url: pr.attachment_url,
          attachmentUrl: pr.attachment_url,
          attachment_name: pr.attachment_name,
          attachmentName: pr.attachment_name,
          attachment_type: pr.attachment_type,
          attachmentType: pr.attachment_type,
          is_deleted: false,
          isDeleted: false,
        };
      }
    }

    const { rows: msgRows } = await client.query(
      `INSERT INTO chat_messages (
         conversation_id, sender_id, sender_type, message_type, message, status,
         attachment_url, attachment_name, attachment_type, attachment_size, storage_key,
         duration, reply_to_message_id, sent_at, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, 'SENT', $6, $7, $8, $9, $10, $11, $12, NOW(), NOW(), NOW())
       RETURNING *`,
      [
        conversationId,
        senderId,
        senderType,
        messageType,
        messageText,
        attachmentData?.attachmentUrl ?? null,
        attachmentData?.attachmentName ?? null,
        attachmentData?.attachmentType ?? null,
        attachmentData?.attachmentSize ?? null,
        attachmentData?.storageKey ?? null,
        attachmentData?.duration ?? null,
        validatedReplyToId,
      ],
    );

    const savedMsg: ChatMessage = msgRows[0];
    if (replyToPreview) {
      savedMsg.reply_to = replyToPreview;
      savedMsg.replyTo = replyToPreview;
      savedMsg.reply_to_message_id = replyToPreview.id;
      savedMsg.replyToMessageId = replyToPreview.id;
    }

    await client.query(
      `UPDATE chat_conversations
       SET last_message_id = $1,
           last_message_at = $2,
           updated_at = NOW()
       WHERE id = $3`,
      [savedMsg.id, savedMsg.sent_at, conversationId],
    );

    await client.query('COMMIT');
    return savedMsg;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function findMessageById(
  messageId: string,
): Promise<ChatMessage | null> {
  await ensureChatTables();
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT 
        m.*,
        parent_m.id as parent_id,
        parent_m.sender_type as parent_sender_type,
        parent_m.sender_id as parent_sender_id,
        parent_m.message as parent_message,
        parent_m.message_type as parent_message_type,
        parent_m.attachment_url as parent_attachment_url,
        parent_m.attachment_name as parent_attachment_name,
        parent_m.attachment_type as parent_attachment_type,
        COALESCE(p.name, pp.full_name, d.name, dp.full_name) as parent_sender_name
       FROM chat_messages m
       LEFT JOIN chat_messages parent_m ON m.reply_to_message_id = parent_m.id
       LEFT JOIN patients p ON (parent_m.sender_id = p.id OR parent_m.sender_id = p.user_account_id)
       LEFT JOIN patient_profiles pp ON (p.user_account_id IS NOT NULL AND pp.user_id = p.user_account_id) OR (parent_m.sender_id = pp.user_id)
       LEFT JOIN doctors d ON (parent_m.sender_id = d.id OR parent_m.sender_id = d.user_account_id)
       LEFT JOIN doctor_profiles dp ON (d.user_account_id IS NOT NULL AND dp.user_id = d.user_account_id) OR (parent_m.sender_id = dp.user_id)
       WHERE m.id = $1 LIMIT 1`,
      [messageId],
    );
    if (!rows[0]) return null;
    const r = rows[0];
    let replyToPreview: QuotedMessagePreview | null = null;
    if (r.reply_to_message_id) {
      if (r.parent_id) {
        replyToPreview = {
          id: r.parent_id,
          sender_type: r.parent_sender_type,
          senderType: r.parent_sender_type,
          sender_id: r.parent_sender_id,
          senderId: r.parent_sender_id,
          sender_name: r.parent_sender_name || (r.parent_sender_type === 'DOCTOR' ? 'Doctor' : 'Patient'),
          senderName: r.parent_sender_name || (r.parent_sender_type === 'DOCTOR' ? 'Doctor' : 'Patient'),
          message: r.parent_message,
          content: r.parent_message,
          message_type: r.parent_message_type,
          messageType: r.parent_message_type,
          attachment_url: r.parent_attachment_url,
          attachmentUrl: r.parent_attachment_url,
          attachment_name: r.parent_attachment_name,
          attachmentName: r.parent_attachment_name,
          attachment_type: r.parent_attachment_type,
          attachmentType: r.parent_attachment_type,
          is_deleted: false,
          isDeleted: false,
        };
      } else {
        replyToPreview = {
          id: r.reply_to_message_id,
          is_deleted: true,
          isDeleted: true,
        };
      }
    }
    return {
      ...r,
      is_deleted: Boolean(r.is_deleted),
      isDeleted: Boolean(r.is_deleted),
      deleted_at: r.deleted_at || null,
      deletedAt: r.deleted_at || null,
      reply_to_message_id: r.reply_to_message_id || null,
      replyToMessageId: r.reply_to_message_id || null,
      reply_to: replyToPreview,
      replyTo: replyToPreview,
    };
  } finally {
    client.release();
  }
}

/**
 * The newest `limit` messages, or the newest `limit` older than message
 * `beforeId`, oldest first. The id breaks ties between messages saved in the
 * same instant, so paging never skips or repeats one. Messages that `viewerId`
 * deleted for themselves are left out.
 */
export async function getMessagesByConversation(
  conversationId: string,
  limit = 30,
  beforeId?: string,
  viewerId?: string,
): Promise<ChatMessage[]> {
  await ensureChatTables();
  const client = await pool.connect();
  try {
    const params: any[] = [conversationId];
    let olderThan = '';
    if (beforeId) {
      params.push(beforeId);
      olderThan = `
          AND (created_at, id) < (
            SELECT created_at, id FROM chat_messages WHERE id = $2 AND conversation_id = $1
          )`;
    }
    let visible = '';
    if (viewerId) {
      params.push(viewerId);
      visible = ` AND ${notDeletedFor('chat_messages', params.length)}`;
    }
    params.push(limit);

    // The page is picked before the name joins: they can match one message to
    // several rows, and only this page's messages need them.
    const query = `
      WITH page AS (
        SELECT * FROM chat_messages
        WHERE conversation_id = $1${olderThan}${visible}
        ORDER BY created_at DESC, id DESC
        LIMIT $${params.length}
      )
      SELECT
        m.*,
        COALESCE(sm_p.name, sm_pp.full_name, sm_d.name, sm_dp.full_name, sm_au.name, sm_au.username, sm_ua.username, m.sender_type) as sender_name,
        COALESCE(sm_au.role, sm_ua.role, CASE WHEN sm_d.id IS NOT NULL THEN 'DOCTOR' WHEN sm_p.id IS NOT NULL THEN 'PATIENT' ELSE m.sender_type END) as sender_role,
        CASE 
          WHEN m.sender_id = c.patient_id THEN c.doctor_id 
          WHEN m.sender_id = c.doctor_id THEN c.patient_id 
          WHEN m.sender_type = 'PATIENT' THEN c.doctor_id 
          ELSE c.patient_id 
        END as recipient_id,
        CASE 
          WHEN (CASE WHEN m.sender_id = c.patient_id THEN c.doctor_id WHEN m.sender_id = c.doctor_id THEN c.patient_id WHEN m.sender_type = 'PATIENT' THEN c.doctor_id ELSE c.patient_id END) = c.doctor_id THEN 'DOCTOR' 
          ELSE 'PATIENT' 
        END as recipient_role,
        parent_m.id as parent_id,
        parent_m.sender_type as parent_sender_type,
        parent_m.sender_id as parent_sender_id,
        parent_m.message as parent_message,
        parent_m.message_type as parent_message_type,
        parent_m.attachment_url as parent_attachment_url,
        parent_m.attachment_name as parent_attachment_name,
        parent_m.attachment_type as parent_attachment_type,
        COALESCE(p.name, pp.full_name, d.name, dp.full_name, parent_au.name, parent_au.username, parent_ua.username) as parent_sender_name
      FROM page m
      LEFT JOIN chat_conversations c ON m.conversation_id = c.id
      LEFT JOIN chat_messages parent_m ON m.reply_to_message_id = parent_m.id
      LEFT JOIN patients p ON (parent_m.sender_id = p.id OR parent_m.sender_id = p.user_account_id)
      LEFT JOIN patient_profiles pp ON (p.user_account_id IS NOT NULL AND pp.user_id = p.user_account_id) OR (parent_m.sender_id = pp.user_id)
      LEFT JOIN doctors d ON (parent_m.sender_id = d.id OR parent_m.sender_id = d.user_account_id)
      LEFT JOIN doctor_profiles dp ON (d.user_account_id IS NOT NULL AND dp.user_id = d.user_account_id) OR (parent_m.sender_id = dp.user_id)
      LEFT JOIN admin_users parent_au ON (parent_m.sender_id = parent_au.id)
      LEFT JOIN user_accounts parent_ua ON (parent_m.sender_id = parent_ua.id)
      LEFT JOIN patients sm_p ON (m.sender_id = sm_p.id OR m.sender_id = sm_p.user_account_id)
      LEFT JOIN patient_profiles sm_pp ON (sm_p.user_account_id IS NOT NULL AND sm_pp.user_id = sm_p.user_account_id) OR (m.sender_id = sm_pp.user_id)
      LEFT JOIN doctors sm_d ON (m.sender_id = sm_d.id OR m.sender_id = sm_d.user_account_id)
      LEFT JOIN doctor_profiles sm_dp ON (sm_d.user_account_id IS NOT NULL AND sm_dp.user_id = sm_d.user_account_id) OR (m.sender_id = sm_dp.user_id)
      LEFT JOIN admin_users sm_au ON (m.sender_id = sm_au.id)
      LEFT JOIN user_accounts sm_ua ON (m.sender_id = sm_ua.id)
      ORDER BY m.created_at DESC, m.id DESC
    `;

    const { rows: joined } = await client.query(query, params);
    const rows = [...new Map(joined.map((r: any) => [r.id, r])).values()];
    const mapped: ChatMessage[] = rows.map((r: any) => {
      let replyToPreview: QuotedMessagePreview | null = null;
      if (r.reply_to_message_id) {
        if (r.parent_id) {
          replyToPreview = {
            id: r.parent_id,
            sender_type: r.parent_sender_type,
            senderType: r.parent_sender_type,
            sender_id: r.parent_sender_id,
            senderId: r.parent_sender_id,
            sender_name: r.parent_sender_name || (r.parent_sender_type === 'DOCTOR' ? 'Doctor' : 'Patient'),
            senderName: r.parent_sender_name || (r.parent_sender_type === 'DOCTOR' ? 'Doctor' : 'Patient'),
            message: r.parent_message,
            content: r.parent_message,
            message_type: r.parent_message_type,
            messageType: r.parent_message_type,
            attachment_url: r.parent_attachment_url,
            attachmentUrl: r.parent_attachment_url,
            attachment_name: r.parent_attachment_name,
            attachmentName: r.parent_attachment_name,
            attachment_type: r.parent_attachment_type,
            attachmentType: r.parent_attachment_type,
            is_deleted: false,
            isDeleted: false,
          };
        } else {
          replyToPreview = {
            id: r.reply_to_message_id,
            is_deleted: true,
            isDeleted: true,
          };
        }
      }
      return {
        ...r,
        sender_id: r.sender_id,
        senderId: r.sender_id,
        sender_type: r.sender_type,
        senderType: r.sender_type,
        sender_role: r.sender_role || (r.sender_type === 'PATIENT' ? 'patient' : 'doctor'),
        senderRole: r.sender_role || (r.sender_type === 'PATIENT' ? 'patient' : 'doctor'),
        sender_name: r.sender_name || (r.sender_type === 'DOCTOR' ? 'Doctor' : 'Patient'),
        senderName: r.sender_name || (r.sender_type === 'DOCTOR' ? 'Doctor' : 'Patient'),
        recipient_id: r.recipient_id || null,
        recipientId: r.recipient_id || null,
        recipient_role: r.recipient_role || (r.sender_type === 'PATIENT' ? 'doctor' : 'patient'),
        recipientRole: r.recipient_role || (r.sender_type === 'PATIENT' ? 'doctor' : 'patient'),
        conversation_id: r.conversation_id,
        conversationId: r.conversation_id,
        is_deleted: Boolean(r.is_deleted),
        isDeleted: Boolean(r.is_deleted),
        deleted_at: r.deleted_at || null,
        deletedAt: r.deleted_at || null,
        reply_to_message_id: r.reply_to_message_id || null,
        replyToMessageId: r.reply_to_message_id || null,
        reply_to: replyToPreview,
        replyTo: replyToPreview,
      };
    });
    // Reverse to return in chronological order (oldest to newest)
    return mapped.reverse();
  } finally {
    client.release();
  }
}

export async function searchMessagesInConversation(
  conversationId: string,
  query: string,
  limit = 30,
  offset = 0,
  viewerId?: string,
): Promise<ChatMessage[]> {
  await ensureChatTables();
  const client = await pool.connect();
  try {
    const escapedQuery = query.replace(/[%_\\]/g, '\\$&');
    const searchPattern = `%${escapedQuery}%`;

    const sql = `
      SELECT 
        m.*,
        COALESCE(sm_p.name, sm_pp.full_name, sm_d.name, sm_dp.full_name, sm_au.name, sm_au.username, sm_ua.username, m.sender_type) as sender_name,
        COALESCE(sm_au.role, sm_ua.role, CASE WHEN sm_d.id IS NOT NULL THEN 'DOCTOR' WHEN sm_p.id IS NOT NULL THEN 'PATIENT' ELSE m.sender_type END) as sender_role,
        CASE 
          WHEN m.sender_id = c.patient_id THEN c.doctor_id 
          WHEN m.sender_id = c.doctor_id THEN c.patient_id 
          WHEN m.sender_type = 'PATIENT' THEN c.doctor_id 
          ELSE c.patient_id 
        END as recipient_id,
        CASE 
          WHEN (CASE WHEN m.sender_id = c.patient_id THEN c.doctor_id WHEN m.sender_id = c.doctor_id THEN c.patient_id WHEN m.sender_type = 'PATIENT' THEN c.doctor_id ELSE c.patient_id END) = c.doctor_id THEN 'DOCTOR' 
          ELSE 'PATIENT' 
        END as recipient_role,
        parent_m.id as parent_id,
        parent_m.sender_type as parent_sender_type,
        parent_m.sender_id as parent_sender_id,
        parent_m.message as parent_message,
        parent_m.message_type as parent_message_type,
        parent_m.attachment_url as parent_attachment_url,
        parent_m.attachment_name as parent_attachment_name,
        parent_m.attachment_type as parent_attachment_type,
        COALESCE(parent_p.name, parent_pp.full_name, parent_d.name, parent_dp.full_name, parent_au.name, parent_au.username, parent_ua.username) as parent_sender_name
      FROM chat_messages m
      LEFT JOIN chat_conversations c ON m.conversation_id = c.id
      LEFT JOIN patients p ON (m.sender_id = p.id OR m.sender_id = p.user_account_id)
      LEFT JOIN patient_profiles pp ON (p.user_account_id IS NOT NULL AND pp.user_id = p.user_account_id) OR (m.sender_id = pp.user_id)
      LEFT JOIN doctors d ON (m.sender_id = d.id OR m.sender_id = d.user_account_id)
      LEFT JOIN doctor_profiles dp ON (d.user_account_id IS NOT NULL AND dp.user_id = d.user_account_id) OR (m.sender_id = dp.user_id)
      LEFT JOIN chat_messages parent_m ON m.reply_to_message_id = parent_m.id
      LEFT JOIN patients parent_p ON (parent_m.sender_id = parent_p.id OR parent_m.sender_id = parent_p.user_account_id)
      LEFT JOIN patient_profiles parent_pp ON (parent_p.user_account_id IS NOT NULL AND parent_pp.user_id = parent_p.user_account_id) OR (parent_m.sender_id = parent_pp.user_id)
      LEFT JOIN doctors parent_d ON (parent_m.sender_id = parent_d.id OR parent_m.sender_id = parent_d.user_account_id)
      LEFT JOIN doctor_profiles parent_dp ON (parent_d.user_account_id IS NOT NULL AND parent_dp.user_id = parent_d.user_account_id) OR (parent_m.sender_id = parent_dp.user_id)
      LEFT JOIN admin_users parent_au ON (parent_m.sender_id = parent_au.id)
      LEFT JOIN user_accounts parent_ua ON (parent_m.sender_id = parent_ua.id)
      LEFT JOIN patients sm_p ON (m.sender_id = sm_p.id OR m.sender_id = sm_p.user_account_id)
      LEFT JOIN patient_profiles sm_pp ON (sm_p.user_account_id IS NOT NULL AND sm_pp.user_id = sm_p.user_account_id) OR (m.sender_id = sm_pp.user_id)
      LEFT JOIN doctors sm_d ON (m.sender_id = sm_d.id OR m.sender_id = sm_d.user_account_id)
      LEFT JOIN doctor_profiles sm_dp ON (sm_d.user_account_id IS NOT NULL AND sm_dp.user_id = sm_d.user_account_id) OR (m.sender_id = sm_dp.user_id)
      LEFT JOIN admin_users sm_au ON (m.sender_id = sm_au.id)
      LEFT JOIN user_accounts sm_ua ON (m.sender_id = sm_ua.id)
      WHERE m.conversation_id = $1
        AND (m.is_deleted IS NOT TRUE)
        ${viewerId ? `AND ${notDeletedFor('m', 5)}` : ''}
        AND (
          m.message ILIKE $2
          OR (m.attachment_name IS NOT NULL AND m.attachment_name ILIKE $2)
        )
      ORDER BY m.created_at DESC
      LIMIT $3 OFFSET $4
    `;

    const { rows } = await client.query(sql, [
      conversationId,
      searchPattern,
      limit,
      offset,
      ...(viewerId ? [viewerId] : []),
    ]);

    return rows.map((r: any) => {
      let replyToPreview: QuotedMessagePreview | null = null;
      if (r.reply_to_message_id) {
        if (r.parent_id) {
          replyToPreview = {
            id: r.parent_id,
            sender_type: r.parent_sender_type,
            senderType: r.parent_sender_type,
            sender_id: r.parent_sender_id,
            senderId: r.parent_sender_id,
            sender_name: r.parent_sender_name || (r.parent_sender_type === 'DOCTOR' ? 'Doctor' : 'Patient'),
            senderName: r.parent_sender_name || (r.parent_sender_type === 'DOCTOR' ? 'Doctor' : 'Patient'),
            message: r.parent_message,
            content: r.parent_message,
            message_type: r.parent_message_type,
            messageType: r.parent_message_type,
            attachment_url: r.parent_attachment_url,
            attachmentUrl: r.parent_attachment_url,
            attachment_name: r.parent_attachment_name,
            attachmentName: r.parent_attachment_name,
            attachment_type: r.parent_attachment_type,
            attachmentType: r.parent_attachment_type,
            is_deleted: false,
            isDeleted: false,
          };
        } else {
          replyToPreview = {
            id: r.reply_to_message_id,
            is_deleted: true,
            isDeleted: true,
          };
        }
      }

      return {
        ...r,
        sender_id: r.sender_id,
        senderId: r.sender_id,
        sender_type: r.sender_type,
        senderType: r.sender_type,
        sender_role: r.sender_role || (r.sender_type === 'PATIENT' ? 'patient' : 'doctor'),
        senderRole: r.sender_role || (r.sender_type === 'PATIENT' ? 'patient' : 'doctor'),
        sender_name: r.sender_name || (r.sender_type === 'DOCTOR' ? 'Doctor' : 'Patient'),
        senderName: r.sender_name || (r.sender_type === 'DOCTOR' ? 'Doctor' : 'Patient'),
        recipient_id: r.recipient_id || null,
        recipientId: r.recipient_id || null,
        recipient_role: r.recipient_role || (r.sender_type === 'PATIENT' ? 'doctor' : 'patient'),
        recipientRole: r.recipient_role || (r.sender_type === 'PATIENT' ? 'doctor' : 'patient'),
        conversation_id: r.conversation_id,
        conversationId: r.conversation_id,
        is_deleted: Boolean(r.is_deleted),
        isDeleted: Boolean(r.is_deleted),
        deleted_at: r.deleted_at || null,
        deletedAt: r.deleted_at || null,
        reply_to_message_id: r.reply_to_message_id || null,
        replyToMessageId: r.reply_to_message_id || null,
        reply_to: replyToPreview,
        replyTo: replyToPreview,
      };
    });
  } finally {
    client.release();
  }
}

export async function markMessagesAsRead(
  conversationId: string,
  readerSenderType: SenderType,
  messageIds?: string[],
): Promise<string[]> {
  await ensureChatTables();
  const client = await pool.connect();
  try {
    const targetSenderType = readerSenderType === 'PATIENT' ? 'DOCTOR' : 'PATIENT';
    let query = `
      UPDATE chat_messages
      SET status = 'READ',
          read_at = COALESCE(read_at, NOW()),
          delivered_at = COALESCE(delivered_at, NOW()),
          updated_at = NOW()
      WHERE conversation_id = $1
        AND sender_type = $2
        AND status != 'READ'
    `;
    const params: any[] = [conversationId, targetSenderType];

    if (messageIds && messageIds.length > 0) {
      params.push(messageIds);
      query += ` AND id = ANY($3::uuid[])`;
    }

    query += ` RETURNING id`;

    const { rows } = await client.query(query, params);
    return rows.map(r => r.id);
  } finally {
    client.release();
  }
}

export async function markMessagesAsDelivered(
  conversationId: string,
  recipientSenderType: SenderType,
  messageIds?: string[],
): Promise<string[]> {
  await ensureChatTables();
  const client = await pool.connect();
  try {
    const targetSenderType = recipientSenderType === 'PATIENT' ? 'DOCTOR' : 'PATIENT';
    let query = `
      UPDATE chat_messages
      SET status = 'DELIVERED',
          delivered_at = COALESCE(delivered_at, NOW()),
          updated_at = NOW()
      WHERE conversation_id = $1
        AND sender_type = $2
        AND status = 'SENT'
    `;
    const params: any[] = [conversationId, targetSenderType];

    if (messageIds && messageIds.length > 0) {
      params.push(messageIds);
      query += ` AND id = ANY($3::uuid[])`;
    }

    query += ` RETURNING id`;

    const { rows } = await client.query(query, params);
    return rows.map(r => r.id);
  } finally {
    client.release();
  }
}

export interface PendingDeliveryResult {
  conversationId: string;
  messageIds: string[];
  senderUserId?: string;
}

export async function markPendingMessagesDeliveredForRecipient(
  recipientIds: string | string[],
  recipientSenderType: SenderType,
): Promise<PendingDeliveryResult[]> {
  await ensureChatTables();
  const client = await pool.connect();
  const ids = Array.isArray(recipientIds) ? recipientIds : [recipientIds];
  const targetSenderType = recipientSenderType === 'PATIENT' ? 'DOCTOR' : 'PATIENT';

  try {
    const query = `
      UPDATE chat_messages
      SET status = 'DELIVERED',
          delivered_at = COALESCE(delivered_at, NOW()),
          updated_at = NOW()
      WHERE conversation_id IN (
        SELECT id FROM chat_conversations
        WHERE (
          $1::text = 'PATIENT' AND (
            patient_id = ANY($2::uuid[])
            OR patient_id IN (
              SELECT p.id FROM patients p
              WHERE p.user_account_id = ANY($2::uuid[]) OR p.id = ANY($2::uuid[]) OR (p.user_id IS NOT NULL AND p.user_id = ANY($2::uuid[]))
            )
            OR patient_id IN (
              SELECT pp.user_id FROM patient_profiles pp WHERE pp.user_id = ANY($2::uuid[])
            )
          )
        ) OR (
          $1::text = 'DOCTOR' AND (
            doctor_id = ANY($2::uuid[])
            OR doctor_id IN (
              SELECT d.id FROM doctors d
              WHERE d.user_account_id = ANY($2::uuid[]) OR d.id = ANY($2::uuid[])
            )
            OR doctor_id IN (
              SELECT dp.user_id FROM doctor_profiles dp WHERE dp.user_id = ANY($2::uuid[])
            )
          )
        )
      )
      AND sender_type = $3
      AND status = 'SENT'
      RETURNING id, conversation_id, sender_id;
    `;
    const { rows } = await client.query(query, [
      recipientSenderType,
      ids,
      targetSenderType,
    ]);

    const map = new Map<string, { conversationId: string; messageIds: string[]; senderUserId?: string }>();
    for (const r of rows) {
      if (!map.has(r.conversation_id)) {
        map.set(r.conversation_id, {
          conversationId: r.conversation_id,
          messageIds: [],
          senderUserId: r.sender_id || undefined,
        });
      }
      map.get(r.conversation_id)!.messageIds.push(r.id);
    }
    return Array.from(map.values());
  } finally {
    client.release();
  }
}

/** Hides a message from one user only; everyone else still sees it. */
export async function deleteMessageForUser(messageId: string, userId: string): Promise<void> {
  await ensureChatTables();
  await pool.query(
    `INSERT INTO chat_message_user_deletions (message_id, user_id)
     VALUES ($1, $2)
     ON CONFLICT (message_id, user_id) DO NOTHING`,
    [messageId, userId],
  );
}

export async function deleteMessage(
  messageId: string,
  conversationId: string,
): Promise<ChatMessage | null> {
  await ensureChatTables();
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `UPDATE chat_messages
       SET is_deleted = TRUE,
           deleted_at = NOW(),
           message = 'This message was deleted',
           attachment_url = NULL,
           attachment_name = NULL,
           attachment_type = NULL,
           attachment_size = NULL,
           storage_key = NULL,
           updated_at = NOW()
       WHERE id = $1 AND conversation_id = $2
       RETURNING *`,
      [messageId, conversationId],
    );

    if (rows.length === 0) return null;

    // Update conversation updated_at if this was the last message
    await client.query(
      `UPDATE chat_conversations
       SET updated_at = NOW()
       WHERE id = $1 AND last_message_id = $2`,
      [conversationId, messageId],
    );

    const r = rows[0];
    return {
      ...r,
      is_deleted: true,
      isDeleted: true,
      deleted_at: r.deleted_at,
      deletedAt: r.deleted_at,
      conversationId: r.conversation_id,
      senderId: r.sender_id,
      senderType: r.sender_type,
      messageType: r.message_type,
      sentAt: r.sent_at,
      deliveredAt: r.delivered_at,
      readAt: r.read_at,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      attachmentUrl: null,
      attachmentName: null,
      attachmentType: null,
      attachmentSize: null,
      storageKey: null,
      replyToMessageId: r.reply_to_message_id || null,
      reply_to_message_id: r.reply_to_message_id || null,
    };
  } finally {
    client.release();
  }
}

export async function getAllConversationsForUser(
  userIds: string[],
  viewerId: string,
): Promise<ChatConversation[]> {
  await ensureChatTables();
  const client = await pool.connect();

  try {
    const { rows } = await client.query(
      `SELECT c.id,
              c.id as conversation_id,
              c.patient_id,
              c.doctor_id,
              c.status,
              c.last_message_id,
              c.last_message_at,
              c.created_at,
              c.updated_at,
              m.message as last_message,
              -- Patient side details
              COALESCE(p.name, pp.full_name, au_p.username, mau_p.name, u_p.username, 'Patient') as patient_name,
              COALESCE(p.phone, usr_p.mobile_number, u_p.username, '') as patient_phone,
              COALESCE(p.profile_image_url, pp.profile_image_url, '') as patient_profile_image,
              COALESCE(p.profile_image_url, pp.profile_image_url, '') as patient_avatar,
              -- Doctor side details
              COALESCE(d.name, dp.full_name, au_d.username, mau_d.name, u_d.username, 'Doctor') as doctor_name,
              COALESCE(d.specialization, dp.specialty, au_d.role, mau_d.role, 'General Medicine') as specialization,
              COALESCE(au_p.role, mau_p.role, 'PATIENT') as patient_role,
              COALESCE(au_d.role, mau_d.role, 'DOCTOR') as doctor_role,
              COALESCE(d.profile_image_url, dp.profile_image_url, '') as doctor_avatar,
              COALESCE(d.profile_image_url, dp.profile_image_url, '') as doctor_profile_image,
              COALESCE(d.profile_image_url, dp.profile_image_url, '') as profile_image_url,
              -- Unread count for messages sent by the other party
              COALESCE(
                (
                  SELECT COUNT(*)::int
                  FROM chat_messages unread_m
                  WHERE unread_m.conversation_id = c.id
                    AND unread_m.sender_id != ALL($1::uuid[])
                    AND unread_m.status != 'READ'
                    AND unread_m.is_deleted IS NOT TRUE
                    AND ${notDeletedFor('unread_m', 2)}
                ),
                0
              ) as unread_count
       FROM chat_conversations c
       ${lastVisibleMessageJoin(2)}
       LEFT JOIN patients p ON (c.patient_id = p.id OR c.patient_id = p.user_account_id OR (p.user_id IS NOT NULL AND c.patient_id = p.user_id))
       LEFT JOIN patient_profiles pp ON (p.user_account_id IS NOT NULL AND pp.user_id = p.user_account_id) OR (c.patient_id = pp.user_id)
       LEFT JOIN user_accounts u_p ON (p.user_account_id = u_p.id OR c.patient_id = u_p.id)
       LEFT JOIN users usr_p ON (c.patient_id = usr_p.id OR (p.user_id IS NOT NULL AND p.user_id = usr_p.id))
       LEFT JOIN admin_users au_p ON (c.patient_id = au_p.id)
       LEFT JOIN master_admin_users mau_p ON (c.patient_id = mau_p.id)
       LEFT JOIN tenant_admin_master_login tau_p ON (c.patient_id = tau_p.id)
       LEFT JOIN doctors d ON (c.doctor_id = d.id OR c.doctor_id = d.user_account_id)
       LEFT JOIN doctor_profiles dp ON (d.user_account_id IS NOT NULL AND dp.user_id = d.user_account_id) OR (c.doctor_id = dp.user_id)
       LEFT JOIN user_accounts u_d ON (d.user_account_id = u_d.id OR c.doctor_id = u_d.id)
       LEFT JOIN admin_users au_d ON (c.doctor_id = au_d.id)
       LEFT JOIN master_admin_users mau_d ON (c.doctor_id = mau_d.id)
       LEFT JOIN tenant_admin_master_login tau_d ON (c.doctor_id = tau_d.id)
       WHERE c.patient_id = ANY($1::uuid[])
          OR c.doctor_id = ANY($1::uuid[])
          OR c.patient_id IN (
            SELECT p.id FROM patients p
            WHERE p.user_account_id = ANY($1::uuid[]) OR p.id = ANY($1::uuid[]) OR (p.user_id IS NOT NULL AND p.user_id = ANY($1::uuid[]))
          )
          OR c.patient_id IN (
            SELECT pp.user_id FROM patient_profiles pp WHERE pp.user_id = ANY($1::uuid[])
          )
          OR c.doctor_id IN (
            SELECT d.id FROM doctors d
            WHERE d.user_account_id = ANY($1::uuid[]) OR d.id = ANY($1::uuid[])
          )
          OR c.doctor_id IN (
            SELECT dp.user_id FROM doctor_profiles dp WHERE dp.user_id = ANY($1::uuid[])
          )
       ORDER BY COALESCE(c.last_message_at, c.created_at) DESC`,
      [userIds, viewerId],
    );
    return rows;
  } finally {
    client.release();
  }
}

export async function getChatDoctors(
  excludeUserIds: string[] = [],
  search?: string,
  speciality?: string,
): Promise<any[]> {
  const client = await pool.connect();
  try {
    let query = `
      SELECT d.id,
             d.name,
             d.specialization,
             d.phone,
             d.email,
             d.user_account_id,
             COALESCE(d.profile_image_url, dp.profile_image_url, '') as profile_image_url,
             d.status
      FROM doctors d
      LEFT JOIN doctor_profiles dp ON (d.user_account_id IS NOT NULL AND dp.user_id = d.user_account_id)
      WHERE (d.status IS NULL OR d.status = 'ACTIVE')
    `;
    const params: any[] = [];

    if (excludeUserIds.length > 0) {
      params.push(excludeUserIds);
      query += ` AND (d.id != ALL($${params.length}::uuid[]) AND (d.user_account_id IS NULL OR d.user_account_id != ALL($${params.length}::uuid[])))`;
    }

    if (speciality && speciality.toLowerCase() !== 'all') {
      params.push(`%${speciality}%`);
      query += ` AND d.specialization ILIKE $${params.length}`;
    }

    if (search && search.trim().length > 0) {
      params.push(`%${search.trim()}%`);
      query += ` AND (d.name ILIKE $${params.length} OR d.specialization ILIKE $${params.length} OR d.email ILIKE $${params.length} OR d.phone ILIKE $${params.length})`;
    }

    query += ` ORDER BY d.name ASC`;
    const { rows } = await client.query(query, params);
    return rows;
  } finally {
    client.release();
  }
}

export async function getChatPatients(
  excludeUserIds: string[] = [],
  search?: string,
): Promise<any[]> {
  const client = await pool.connect();
  try {
    let query = `
      SELECT p.id,
             p.name,
             p.phone,
             p.email,
             p.gender,
             p.age,
             p.user_account_id,
             p.user_id,
             p.mrn,
             COALESCE(p.profile_image_url, pp.profile_image_url, '') as profile_image_url,
             p.status
      FROM patients p
      LEFT JOIN patient_profiles pp ON (p.user_account_id IS NOT NULL AND pp.user_id = p.user_account_id) OR (p.user_id IS NOT NULL AND pp.user_id = p.user_id)
      WHERE (p.status IS NULL OR p.status = 'ACTIVE')
    `;
    const params: any[] = [];

    if (excludeUserIds.length > 0) {
      params.push(excludeUserIds);
      query += ` AND (p.id != ALL($${params.length}::uuid[]) AND (p.user_account_id IS NULL OR p.user_account_id != ALL($${params.length}::uuid[])))`;
    }

    if (search && search.trim().length > 0) {
      params.push(`%${search.trim()}%`);
      query += ` AND (p.name ILIKE $${params.length} OR p.phone ILIKE $${params.length} OR p.email ILIKE $${params.length})`;
    }

    query += ` ORDER BY p.name ASC`;
    const { rows } = await client.query(query, params);
    return rows;
  } finally {
    client.release();
  }
}

export async function getChatOtherUsers(
  excludeUserIds: string[] = [],
  search?: string,
): Promise<any[]> {
  const client = await pool.connect();
  try {
    const rawSources: any[] = [];

    // 1. user_accounts (standard admin & staff accounts)
    try {
      const { rows } = await client.query(`
        SELECT id, username as name, role, username as email, NULL::varchar as phone, status, 'user_accounts' as source
        FROM user_accounts
        WHERE lower(role) NOT IN ('patient', 'doctor')
      `);
      rawSources.push(...rows);
    } catch {}

    // 2. tenant_admin_master_login (tenant master admin credentials)
    try {
      const { rows } = await client.query(`
        SELECT id, username as name, role, username as email, phone, status, 'tenant_admin_master_login' as source
        FROM tenant_admin_master_login
        WHERE (status IS NULL OR status = 'ACTIVE')
      `);
      rawSources.push(...rows);
    } catch {}

    // 3. admin_users (if table exists)
    try {
      const { rows } = await client.query(`
        SELECT id, username as name, role, username as email, NULL::varchar as phone, status, 'admin_users' as source
        FROM admin_users
        WHERE (status IS NULL OR status = 'ACTIVE')
      `);
      rawSources.push(...rows);
    } catch {}

    // 4. master_admin_users (if table exists)
    try {
      const { rows } = await client.query(`
        SELECT id, name, role, email, NULL::varchar as phone, status, 'master_admin_users' as source
        FROM master_admin_users
        WHERE (status IS NULL OR status = 'ACTIVE')
      `);
      rawSources.push(...rows);
    } catch {}

    // 5. hospital_staff (staff members)
    try {
      const { rows } = await client.query(`
        SELECT id, name, role, email, phone, status, 'hospital_staff' as source
        FROM hospital_staff
        WHERE (status IS NULL OR status = 'ACTIVE')
      `);
      rawSources.push(...rows);
    } catch {}

    // 6. users table (admin accounts from general users table)
    try {
      const { rows } = await client.query(`
        SELECT id, full_name as name, role::text as role, email, NULL::varchar as phone, 'ACTIVE' as status, 'users' as source
        FROM users
        WHERE lower(role::text) NOT IN ('patient', 'doctor')
          AND (deleted_at IS NULL)
      `);
      rawSources.push(...rows);
    } catch {}

    const searchLower = search ? search.trim().toLowerCase() : '';
    const seen = new Set<string>();
    const results: any[] = [];

    for (const item of rawSources) {
      if (!item || !item.id) continue;
      if (excludeUserIds.length > 0 && excludeUserIds.includes(String(item.id))) continue;

      const dedupeKey = String(item.email || item.name || item.id).trim().toLowerCase();
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      if (searchLower) {
        const nameMatch = item.name && String(item.name).toLowerCase().includes(searchLower);
        const emailMatch = item.email && String(item.email).toLowerCase().includes(searchLower);
        const roleMatch = item.role && String(item.role).toLowerCase().includes(searchLower);
        const phoneMatch = item.phone && String(item.phone).toLowerCase().includes(searchLower);
        if (!nameMatch && !emailMatch && !roleMatch && !phoneMatch) {
          continue;
        }
      }

      results.push({
        id: item.id,
        name: item.name || 'User',
        role: item.role || 'ADMIN',
        email: item.email || null,
        phone: item.phone || null,
        status: item.status || 'ACTIVE',
      });
    }

    results.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return results;
  } finally {
    client.release();
  }
}

/** The latest message of each conversation that the user can still see. */
export async function getLastVisibleMessages(
  conversationIds: string[],
  viewerId: string,
): Promise<Map<string, { message: string | null; message_type: string | null }>> {
  if (conversationIds.length === 0) return new Map();
  await ensureChatTables();
  const { rows } = await pool.query<{
    id: string;
    message: string | null;
    message_type: string | null;
  }>(
    `SELECT c.id, m.message, m.message_type
     FROM chat_conversations c
     ${lastVisibleMessageJoin(2)}
     WHERE c.id = ANY($1::uuid[])`,
    [conversationIds, viewerId],
  );
  return new Map(rows.map((r) => [r.id, r]));
}

export async function getLastMessageAndUnread(
  callerIds: string[],
  peerId: string,
  viewerId: string,
): Promise<{ lastMessage?: string; lastMessageAt?: string; unreadCount: number }> {
  await ensureChatTables();
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT m.message as last_message, m.sent_at as last_message_at,
              COALESCE(
                (
                  SELECT COUNT(*)::int
                  FROM chat_messages unread_m
                  WHERE unread_m.conversation_id = c.id
                    AND unread_m.sender_id != ALL($1::uuid[])
                    AND unread_m.status != 'READ'
                    AND unread_m.is_deleted IS NOT TRUE
                    AND ${notDeletedFor('unread_m', 3)}
                ),
                0
              ) as unread_count
       FROM chat_conversations c
       ${lastVisibleMessageJoin(3)}
       WHERE (
         (
           c.patient_id = ANY($1::uuid[])
           AND
           (c.doctor_id = $2 OR c.doctor_id IN (SELECT user_account_id FROM doctors WHERE id = $2) OR c.doctor_id IN (SELECT id FROM doctors WHERE user_account_id = $2) OR c.doctor_id IN (SELECT user_account_id FROM patients WHERE id = $2) OR c.doctor_id IN (SELECT id FROM patients WHERE user_account_id = $2))
         )
         OR
         (
           c.doctor_id = ANY($1::uuid[])
           AND
           (c.patient_id = $2 OR c.patient_id IN (SELECT user_account_id FROM doctors WHERE id = $2) OR c.patient_id IN (SELECT id FROM doctors WHERE user_account_id = $2) OR c.patient_id IN (SELECT user_account_id FROM patients WHERE id = $2) OR c.patient_id IN (SELECT id FROM patients WHERE user_account_id = $2))
         )
       )
       LIMIT 1`,
      [callerIds, peerId, viewerId],
    );
    if (rows.length === 0) {
      return { unreadCount: 0 };
    }
    return {
      lastMessage: rows[0].last_message || undefined,
      lastMessageAt: rows[0].last_message_at || undefined,
      unreadCount: Number(rows[0].unread_count || 0),
    };
  } finally {
    client.release();
  }
}
