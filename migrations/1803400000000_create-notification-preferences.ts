import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Notification preferences: the optional categories (appointments, reminders,
 * prescriptions, records, chat, announcements) a user has switched off.
 *
 * Separate from user_preferences on purpose: that table's save replaces the
 * whole JSON document, which would drop these settings whenever another
 * screen saves its own preferences.
 *
 * The same migration exists in dr.narendran.backend and
 * dr.narendran.admin_backend (they share one database); IF NOT EXISTS makes
 * running it from either repo safe.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS notification_preferences (
      user_id             uuid PRIMARY KEY,
      disabled_categories text[]      NOT NULL DEFAULT '{}',
      updated_at          timestamptz NOT NULL DEFAULT now()
    );
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DROP TABLE IF EXISTS notification_preferences;`);
}
