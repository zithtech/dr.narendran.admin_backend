import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * changed_by is the id of the signed-in account, and logins live in several tables
 * (user_accounts, admin_users, master_admin_users, client_portals, users). A foreign key to
 * users alone rejects the status changes, visit steps and staff notes of everyone else.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE appointment_status_history
      DROP CONSTRAINT IF EXISTS appointment_status_history_changed_by_fkey;

    COMMENT ON COLUMN appointment_status_history.changed_by IS
      'Account that made the change: an id from user_accounts, admin_users, master_admin_users, client_portals or users.';
  `);
}

/** NOT VALID: rows written by other accounts in the meantime stay as they are. */
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    COMMENT ON COLUMN appointment_status_history.changed_by IS NULL;

    ALTER TABLE appointment_status_history
      ADD CONSTRAINT appointment_status_history_changed_by_fkey
      FOREIGN KEY (changed_by) REFERENCES users(id) NOT VALID;
  `);
}
