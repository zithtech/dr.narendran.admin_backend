import type {MigrationBuilder} from 'node-pg-migrate';

/**
 * How each user arranged each admin table: columns shown or hidden, their
 * order, pinned columns and row height. One row per user per table.
 *
 * Separate from user_preferences on purpose: that table's save replaces the
 * whole JSON document, which would drop these settings whenever another
 * screen saves its own preferences.
 *
 * No foreign key on user_id: logins live in several tables (user_accounts,
 * admin_users, master_admin_users, tenant_admin_master_login, users).
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS table_view_preferences (
      user_id    uuid        NOT NULL,
      table_key  text        NOT NULL,
      prefs      jsonb       NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, table_key)
    );
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DROP TABLE IF EXISTS table_view_preferences;`);
}
