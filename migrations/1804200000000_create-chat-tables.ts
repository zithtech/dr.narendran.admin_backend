import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * The chat tables, so that they no longer depend on the DDL the API runs on first use
 * (ensureChatTables): a runtime role without CREATE/ALTER rights cannot run that.
 *
 * Every statement is idempotent. The tables already exist wherever that DDL, or the mobile
 * backend's 1801500000000_chat_enhancements on the shared database, has run.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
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

    CREATE TABLE IF NOT EXISTS chat_message_user_deletions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      message_id UUID NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
      user_id UUID NOT NULL,
      deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uq_chat_message_user_deletions UNIQUE (message_id, user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_chat_conversations_patient_id ON chat_conversations(patient_id);
    CREATE INDEX IF NOT EXISTS idx_chat_conversations_doctor_id ON chat_conversations(doctor_id);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_conv_created ON chat_messages(conversation_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_sender_id ON chat_messages(sender_id);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_reply_to_id ON chat_messages(reply_to_message_id);
    CREATE INDEX IF NOT EXISTS idx_chat_msg_user_del_user ON chat_message_user_deletions(user_id, message_id);
  `);
}

/**
 * Deliberately keeps the tables: they may be older than this migration and hold patient
 * conversations that the mobile backend also uses. `up` can run again over them.
 */
export async function down(): Promise<void> {
  // Nothing to undo.
}
