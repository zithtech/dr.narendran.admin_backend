import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Removes Common Modules (portal_module_configs rows with portal_type 'COMMON').
 * Only each role's Default Package (PATIENT / DOCTOR / ADMIN rows) and its RBAC
 * permissions decide access now; those rows are not touched.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DELETE FROM portal_module_configs WHERE portal_type = 'COMMON';`);
}

/** Recreates Common Modules with every module on, its original default. */
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    INSERT INTO portal_module_configs (portal_type, module_slug, is_mandatory, is_enabled)
    SELECT 'COMMON', slug, false, true FROM rbac_modules
    ON CONFLICT (portal_type, module_slug) DO NOTHING;
  `);
}
