import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Removes Common Modules (portal_module_configs rows with portal_type 'COMMON').
 * Only each role's Default Package (PATIENT / DOCTOR / ADMIN rows) and its RBAC
 * permissions decide access now; those rows are not touched.
 *
 * The deleted rows are kept, exactly as they were, in a backup table so that a
 * rollback restores them, switched-off modules included.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS portal_module_configs_common_backup_1804000000000 AS
      SELECT * FROM portal_module_configs WHERE portal_type = 'COMMON';
    DELETE FROM portal_module_configs WHERE portal_type = 'COMMON';
  `);
}

/**
 * Puts back Common Modules exactly as they were before `up`. Without the backup
 * the old on/off settings are unknown, and recreating every module as "on" could
 * open modules the hospital had switched off, so the rollback refuses instead.
 */
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DO $$
    BEGIN
      IF to_regclass('portal_module_configs_common_backup_1804000000000') IS NULL THEN
        RAISE EXCEPTION 'Cannot roll back 1804000000000_remove_common_modules: Common Modules were removed without a backup. Restore them from a database backup instead.';
      END IF;
    END $$;

    DELETE FROM portal_module_configs WHERE portal_type = 'COMMON';
    INSERT INTO portal_module_configs SELECT * FROM portal_module_configs_common_backup_1804000000000;
    DROP TABLE portal_module_configs_common_backup_1804000000000;
  `);
}
