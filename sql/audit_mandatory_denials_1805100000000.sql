-- Read-only audit for migration 1805100000000_drop_legacy_mandatory_denials.
--
-- Run it against each database BEFORE that migration is deployed. It lists every
-- row the migration will remove: a role's all-off permission row on a module that
-- the role's portal package makes mandatory. Until now such a row gave no denial
-- (the package default applied); from this release an all-off row is an explicit
-- denial, so each listed row must be confirmed as one of:
--
--   * not intended (written by the old role editor for modules nobody ticked):
--     let the migration remove it; the role keeps the access it has today.
--   * intended (an admin really meant to take the module away from that role):
--     after deploying, open the role in Roles & Permissions and clear that module
--     again, which now saves an explicit denial; or re-insert it from the backup
--     table rbac_role_permissions_mandatory_denials_backup_1805100000000.
--
-- The table has no timestamp or author columns, so the data cannot tell the two
-- apart: the decision is the role owners'. Changes nothing.
--
-- The CASE is resolvePortalType (rbac.service.ts) and must match the migration's;
-- tests/integration/accountLinkAndRbacMigrations.db.test.ts checks that it lists
-- exactly the rows the migration removes.
SELECT p.role_name,
       p.module_slug,
       c.portal_type AS mandatory_in_package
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
            OR coalesce(p.can_write, false) OR coalesce(p.can_delete, false) OR coalesce(p.can_manage, false))
 ORDER BY p.role_name, p.module_slug;
