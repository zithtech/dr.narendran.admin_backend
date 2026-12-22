import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Removes the PATIENT role from Roles & Permissions. Patients keep their access:
 * it comes from the Patient portal's Default Modules and the built-in patient
 * self-service grants (PATIENT_SELF_SERVICE_PERMISSIONS), which apply when no
 * PATIENT role row exists.
 *
 * The deleted rows are kept, exactly as they were, in two backup tables so that
 * a rollback restores them instead of reseeding defaults.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS rbac_roles_patient_backup_1803900000000 AS
      SELECT * FROM rbac_roles WHERE UPPER(name) = 'PATIENT';
    CREATE TABLE IF NOT EXISTS rbac_role_permissions_patient_backup_1803900000000 AS
      SELECT * FROM rbac_role_permissions WHERE UPPER(role_name) = 'PATIENT';

    DELETE FROM rbac_role_permissions WHERE UPPER(role_name) = 'PATIENT';
    DELETE FROM rbac_roles WHERE UPPER(name) = 'PATIENT';
  `);
}

/**
 * Puts back the PATIENT role and its permissions exactly as they were before
 * `up`. Without the backup (the migration ran before backups were taken) the
 * customised permissions cannot be recovered, so the rollback refuses rather
 * than grant defaults the hospital may have switched off.
 */
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DO $$
    BEGIN
      IF to_regclass('rbac_roles_patient_backup_1803900000000') IS NULL
         OR to_regclass('rbac_role_permissions_patient_backup_1803900000000') IS NULL THEN
        RAISE EXCEPTION 'Cannot roll back 1803900000000_remove_patient_rbac_role: the PATIENT role was removed without a backup. Restore its permissions from a database backup instead.';
      END IF;
    END $$;

    DELETE FROM rbac_role_permissions WHERE UPPER(role_name) = 'PATIENT';
    DELETE FROM rbac_roles WHERE UPPER(name) = 'PATIENT';
    INSERT INTO rbac_roles SELECT * FROM rbac_roles_patient_backup_1803900000000;
    INSERT INTO rbac_role_permissions SELECT * FROM rbac_role_permissions_patient_backup_1803900000000;

    DROP TABLE rbac_role_permissions_patient_backup_1803900000000;
    DROP TABLE rbac_roles_patient_backup_1803900000000;
  `);
}
