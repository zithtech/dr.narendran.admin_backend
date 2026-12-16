import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Adopts the portal_module_configs table that
 * rbacService.ensurePortalModuleConfigs used to create at runtime.
 *
 * The per-module rows are still filled in at runtime, because they follow the
 * modules registered in rbac_modules at the time.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS portal_module_configs (
      portal_type TEXT NOT NULL,
      module_slug TEXT NOT NULL,
      is_mandatory BOOLEAN NOT NULL DEFAULT false,
      is_enabled BOOLEAN NOT NULL DEFAULT true,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (portal_type, module_slug)
    );
  `);
}

/**
 * Not reversed: portal_module_configs may already exist from runtime
 * initialization with customized portal package visibility settings.
 */
export async function down(_pgm: MigrationBuilder): Promise<void> {
  // Intentionally empty: see the comment above.
}
