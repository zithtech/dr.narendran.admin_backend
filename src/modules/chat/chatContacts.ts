import { pool } from '@/db/pool.js';

import { ensureChatTables } from './chat.repository.js';

/**
 * Doctor–patient relationships for chat: the "My Patients" (doctor) and
 * "My Doctors" (patient) lists, and the check made before a doctor starts a
 * conversation.
 *
 * A doctor and a patient are related when they share an appointment, a
 * prescription or a conversation with at least one message. (Opening a
 * doctor's chat from the patient app's full doctor list creates an empty
 * conversation; that alone is not a relationship.) Older rows hold either the
 * clinical record id (patients.id / doctors.id) or the login id
 * (user_accounts.id) in those columns, so every match accepts both: callers
 * pass all of a person's ids ("keys").
 *
 * The same file exists in dr.narendran.backend and dr.narendran.admin_backend;
 * keep the two copies identical so both apps list and open the same
 * conversations.
 */

export interface ChatContactRow {
  /** patients.id or doctors.id: never a conversation id. */
  id: string;
  user_account_id: string | null;
  name: string | null;
  /** Patients only. */
  patient_code: string | null;
  /** Doctors only. */
  specialization: string | null;
  profile_image_url: string | null;
  /** The pair's conversation, or null when they have not chatted yet. */
  conversation_id: string | null;
  last_message: string | null;
  last_message_type: string | null;
  last_message_at: string | null;
  unread_count: number;
}

/** `%term%` for ILIKE, with the user's own % and _ matched literally. */
export function searchPattern(search?: string): string | null {
  const term = search?.trim();
  if (!term) return null;
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * The pair's conversation for one list row: the one with the latest message,
 * so both apps open the same one. The unread count is of messages the viewer
 * received ($3 is the sender type of the other side) and has not deleted
 * ($1 holds the viewer's ids).
 */
const CONVERSATION_FOR_ROW = `
  SELECT c.id,
         c.created_at,
         c.last_message_at,
         m.message AS last_message,
         m.message_type AS last_message_type,
         (
           SELECT COUNT(*)::int
           FROM chat_messages um
           WHERE um.conversation_id = c.id
             AND um.sender_type = $3
             AND um.status <> 'READ'
             AND um.is_deleted IS NOT TRUE
             AND NOT EXISTS (
               SELECT 1 FROM chat_message_user_deletions del
               WHERE del.message_id = um.id AND del.user_id = ANY($1::uuid[])
             )
         ) AS unread_count
  FROM chat_conversations c
  LEFT JOIN chat_messages m ON m.id = c.last_message_id`;

/** Conversations first, newest message first; then everyone else by name. */
const ROW_ORDER = `
  ORDER BY (conversation_id IS NULL),
           COALESCE(last_message_at, conversation_created_at) DESC NULLS LAST,
           lower(name) ASC NULLS LAST,
           id ASC`;

/**
 * Patients related to the doctor identified by `doctorKeys`. A patient record
 * owned by the doctor's own login is left out.
 */
export async function getRelatedPatients(
  doctorKeys: string[],
  search?: string,
): Promise<ChatContactRow[]> {
  if (doctorKeys.length === 0) return [];
  await ensureChatTables();
  const { rows } = await pool.query<ChatContactRow>(
    `WITH links AS (
       SELECT patient_id AS key FROM appointments WHERE doctor_id = ANY($1::uuid[])
       UNION
       SELECT patient_id FROM prescriptions WHERE doctor_id = ANY($1::uuid[])
       UNION
       SELECT patient_id FROM chat_conversations
       WHERE doctor_id = ANY($1::uuid[]) AND last_message_id IS NOT NULL
     ),
     related AS (
       SELECT DISTINCT p.id
       FROM patients p
       JOIN links l ON l.key = p.id OR l.key = p.user_account_id
       WHERE p.user_account_id IS NULL OR NOT (p.user_account_id = ANY($1::uuid[]))
     ),
     contacts AS (
       SELECT p.id,
              p.user_account_id,
              p.name,
              COALESCE(NULLIF(p.patient_code, ''), NULLIF(p.legacy_patient_code, '')) AS patient_code,
              NULL::text AS specialization,
              p.profile_image_url,
              conv.id AS conversation_id,
              conv.created_at AS conversation_created_at,
              conv.last_message,
              conv.last_message_type,
              conv.last_message_at,
              COALESCE(conv.unread_count, 0) AS unread_count
       FROM patients p
       JOIN related r ON r.id = p.id
       LEFT JOIN LATERAL (
         ${CONVERSATION_FOR_ROW}
         WHERE c.doctor_id = ANY($1::uuid[])
           AND (c.patient_id = p.id OR c.patient_id = p.user_account_id)
         ORDER BY c.last_message_at DESC NULLS LAST, c.created_at ASC, c.id ASC
         LIMIT 1
       ) conv ON TRUE
       WHERE $2::text IS NULL
          OR p.name ILIKE $2
          OR p.patient_code ILIKE $2
          OR p.legacy_patient_code ILIKE $2
     )
     SELECT id, user_account_id, name, patient_code, specialization, profile_image_url,
            conversation_id, last_message, last_message_type, last_message_at, unread_count
     FROM contacts
     ${ROW_ORDER}`,
    [doctorKeys, searchPattern(search), 'PATIENT'],
  );
  return rows;
}

/**
 * Doctors related to the patient identified by `patientKeys`. A doctor record
 * owned by the patient's own login is left out, and so is an inactive doctor
 * the patient has never chatted with.
 */
export async function getRelatedDoctors(
  patientKeys: string[],
  search?: string,
): Promise<ChatContactRow[]> {
  if (patientKeys.length === 0) return [];
  await ensureChatTables();
  const { rows } = await pool.query<ChatContactRow>(
    `WITH links AS (
       SELECT doctor_id AS key FROM appointments WHERE patient_id = ANY($1::uuid[])
       UNION
       SELECT doctor_id FROM prescriptions WHERE patient_id = ANY($1::uuid[])
       UNION
       SELECT doctor_id FROM chat_conversations
       WHERE patient_id = ANY($1::uuid[]) AND last_message_id IS NOT NULL
     ),
     related AS (
       SELECT DISTINCT d.id
       FROM doctors d
       JOIN links l ON l.key = d.id OR l.key = d.user_account_id
       WHERE d.user_account_id IS NULL OR NOT (d.user_account_id = ANY($1::uuid[]))
     ),
     contacts AS (
       SELECT d.id,
              d.user_account_id,
              d.name,
              NULL::text AS patient_code,
              d.specialization,
              COALESCE(
                NULLIF(d.profile_image_url, ''),
                (SELECT NULLIF(dp.profile_image_url, '')
                 FROM doctor_profiles dp
                 WHERE d.user_account_id IS NOT NULL AND dp.user_id = d.user_account_id
                 LIMIT 1)
              ) AS profile_image_url,
              conv.id AS conversation_id,
              conv.created_at AS conversation_created_at,
              conv.last_message,
              conv.last_message_type,
              conv.last_message_at,
              COALESCE(conv.unread_count, 0) AS unread_count
       FROM doctors d
       JOIN related r ON r.id = d.id
       LEFT JOIN LATERAL (
         ${CONVERSATION_FOR_ROW}
         WHERE c.patient_id = ANY($1::uuid[])
           AND (c.doctor_id = d.id OR c.doctor_id = d.user_account_id)
         ORDER BY c.last_message_at DESC NULLS LAST, c.created_at ASC, c.id ASC
         LIMIT 1
       ) conv ON TRUE
       WHERE (d.status IS NULL OR upper(d.status) = 'ACTIVE' OR conv.id IS NOT NULL)
         AND ($2::text IS NULL OR d.name ILIKE $2 OR d.specialization ILIKE $2)
     )
     SELECT id, user_account_id, name, patient_code, specialization, profile_image_url,
            conversation_id, last_message, last_message_type, last_message_at, unread_count
     FROM contacts
     ${ROW_ORDER}`,
    [patientKeys, searchPattern(search), 'DOCTOR'],
  );
  return rows;
}

/**
 * True when the doctor and patient share an appointment, a prescription or a
 * conversation with at least one message. Checked before a doctor starts a new conversation.
 */
export async function isDoctorPatientRelated(
  doctorKeys: string[],
  patientKeys: string[],
): Promise<boolean> {
  if (doctorKeys.length === 0 || patientKeys.length === 0) return false;
  await ensureChatTables();
  const { rows } = await pool.query<{ related: boolean }>(
    `SELECT (
       EXISTS (SELECT 1 FROM appointments
               WHERE doctor_id = ANY($1::uuid[]) AND patient_id = ANY($2::uuid[]))
       OR EXISTS (SELECT 1 FROM prescriptions
                  WHERE doctor_id = ANY($1::uuid[]) AND patient_id = ANY($2::uuid[]))
       OR EXISTS (SELECT 1 FROM chat_conversations
                  WHERE doctor_id = ANY($1::uuid[]) AND patient_id = ANY($2::uuid[])
                    AND last_message_id IS NOT NULL)
     ) AS related`,
    [doctorKeys, patientKeys],
  );
  return rows[0]?.related === true;
}

/** A patient record and every id it is stored under, or null if none matches. */
export async function findPatientKeys(
  idOrAccountId: string,
): Promise<{ id: string; keys: string[] } | null> {
  const { rows } = await pool.query<{ id: string; user_account_id: string | null }>(
    `SELECT id, user_account_id FROM patients
     WHERE id::text = $1 OR user_account_id::text = $1
     ORDER BY (id::text = $1) DESC
     LIMIT 1`,
    [idOrAccountId],
  );
  const row = rows[0];
  if (!row) return null;
  return { id: row.id, keys: uniqueIds([row.id, row.user_account_id]) };
}

/** A doctor record and every id it is stored under, or null if none matches. */
export async function findDoctorKeys(
  idOrAccountId: string,
): Promise<{ id: string; keys: string[] } | null> {
  const { rows } = await pool.query<{ id: string; user_account_id: string | null }>(
    `SELECT id, user_account_id FROM doctors
     WHERE id::text = $1 OR user_account_id::text = $1
     ORDER BY (id::text = $1) DESC
     LIMIT 1`,
    [idOrAccountId],
  );
  const row = rows[0];
  if (!row) return null;
  return { id: row.id, keys: uniqueIds([row.id, row.user_account_id]) };
}

export function uniqueIds(ids: (string | null | undefined)[]): string[] {
  return Array.from(new Set(ids.filter((id): id is string => Boolean(id))));
}
