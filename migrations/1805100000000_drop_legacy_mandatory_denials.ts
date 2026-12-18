import type {MigrationBuilder} from 'node-pg-migrate';

/**
 * A role's all-off permission row is now an explicit denial for every module,
 * mandatory ones included (see getEffectiveAccess). Before that change, an all-off
 * row on a module the role's portal package makes mandatory still gave the
 * portal's default access, and the role editor wrote such a row for every module
 * an admin never ticked. Those rows record no decision, so they are removed here:
 * each of those roles keeps exactly the access it had (no row = package default).
 *
 * All-off rows on non-mandatory modules are kept: they already hid the module and
 * still do. The removed rows are kept in a backup table, and `down` restores them.
 *
 * The CASE below is resolvePortalType (rbac.service.ts) in SQL; keep them in step.
 */
const BACKUP = 'rbac_role_permissions_mandatory_denials_backup_1805100000000';

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS ${BACKUP} AS
    SELECT p.*
      FROM rbac_role_permissions p
      JOIN portal_module_configs c
        ON upper(c.module_slug) = upper(p.module_slug)
       AND c.is_mandatory
       AND c.portal_type = CASE
             WHEN upper(trim(p.role_name)) IN ('', 'SUPER_ADMIN', 'SUPER ADMIN', 'SYSTEM ADMINISTRATOR') THEN NULL
             WHEN upper(p.role_name) LIKE '%PATIENT%' THEN 'PATIENT'
             WHEN upper(trim(p.role_name)) IN ('PHYSICIAN', 'CLINICIAN') OR upper(p.role_name) LIKE '%DOCTOR%' THEN 'DOCTOR'
             WHEN upper(trim(p.role_name)) IN ('ADMIN', 'ADMINISTRATOR') THEN 'ADMIN'
           END
     WHERE NOT (coalesce(p.can_read, false) OR coalesce(p.can_create, false) OR coalesce(p.can_update, false)
                OR coalesce(p.can_write, false) OR coalesce(p.can_delete, false) OR coalesce(p.can_manage, false));

    DELETE FROM rbac_role_permissions p
     USING ${BACKUP} b
     WHERE p.role_name = b.role_name
       AND p.module_slug = b.module_slug
       AND NOT (coalesce(p.can_read, false) OR coalesce(p.can_create, false) OR coalesce(p.can_update, false)
                OR coalesce(p.can_write, false) OR coalesce(p.can_delete, false) OR coalesce(p.can_manage, false));
  `);
}

/**
 * Puts the removed rows back. A row an admin has saved for the same role and module
 * since then is newer and is kept; roles deleted since then are skipped.
 */
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DO $$
    BEGIN
      IF to_regclass('${BACKUP}') IS NULL THEN
        RAISE EXCEPTION 'Cannot roll back 1805100000000: backup table ${BACKUP} is missing.';
      END IF;
    END $$;

    INSERT INTO rbac_role_permissions
    SELECT b.*
      FROM ${BACKUP} b
     WHERE EXISTS (SELECT 1 FROM rbac_roles r WHERE r.name = b.role_name)
       AND EXISTS (SELECT 1 FROM rbac_modules m WHERE m.slug = b.module_slug)
    ON CONFLICT (role_name, module_slug) DO NOTHING;

    DROP TABLE ${BACKUP};
  `);
}
