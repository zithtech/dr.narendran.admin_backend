import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Adopts the schema that ensureSettingsTables (settings.service.ts) used to
 * create at runtime:
 *   - app_settings key/value table (branding, admin name)
 *   - first_name / last_name / logo_url on admin_users, master_admin_users and
 *     user_accounts (each only if that table exists, as before)
 *   - the SETTINGS RBAC module, granted in full to the administrator roles
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key varchar(100) PRIMARY KEY,
      value text NOT NULL,
      updated_at timestamp with time zone NOT NULL DEFAULT current_timestamp
    );

    DO $$
    BEGIN
      IF to_regclass('public.admin_users') IS NOT NULL THEN
        ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS first_name varchar(255);
        ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS last_name varchar(255);
        ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS logo_url text;
      END IF;

      IF to_regclass('public.master_admin_users') IS NOT NULL THEN
        ALTER TABLE master_admin_users ADD COLUMN IF NOT EXISTS first_name varchar(255);
        ALTER TABLE master_admin_users ADD COLUMN IF NOT EXISTS last_name varchar(255);
        ALTER TABLE master_admin_users ADD COLUMN IF NOT EXISTS logo_url text;
      END IF;

      IF to_regclass('public.user_accounts') IS NOT NULL THEN
        ALTER TABLE user_accounts ADD COLUMN IF NOT EXISTS first_name varchar(255);
        ALTER TABLE user_accounts ADD COLUMN IF NOT EXISTS last_name varchar(255);
        ALTER TABLE user_accounts ADD COLUMN IF NOT EXISTS logo_url text;
      END IF;
    END $$;

    DO $$
    BEGIN
      IF to_regclass('public.rbac_modules') IS NOT NULL THEN
        INSERT INTO rbac_modules (slug, name, description)
        VALUES ('SETTINGS', 'Settings', 'Hospital branding assets, admin profile, and system configuration')
        ON CONFLICT (slug) DO UPDATE SET
          name = EXCLUDED.name,
          description = EXCLUDED.description;

        IF to_regclass('public.rbac_role_permissions') IS NOT NULL THEN
          INSERT INTO rbac_role_permissions (role_name, module_slug, can_read, can_write, can_delete)
          SELECT r.name, 'SETTINGS', true, true, true
          FROM rbac_roles r
          WHERE upper(r.name) IN ('SYSTEM ADMINISTRATOR', 'SUPER_ADMIN', 'SUPER ADMIN', 'ADMIN', 'ADMINISTRATOR')
          ON CONFLICT (role_name, module_slug) DO UPDATE SET can_read = true, can_write = true, can_delete = true;
        END IF;
      END IF;
    END $$;
  `);
}

/**
 * Removes what this migration introduced. Branding values stored in
 * app_settings and on user rows are lost.
 */
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DO $$
    BEGIN
      IF to_regclass('public.rbac_role_permissions') IS NOT NULL THEN
        DELETE FROM rbac_role_permissions WHERE module_slug = 'SETTINGS';
      END IF;
      IF to_regclass('public.rbac_modules') IS NOT NULL THEN
        DELETE FROM rbac_modules WHERE slug = 'SETTINGS';
      END IF;

      IF to_regclass('public.user_accounts') IS NOT NULL THEN
        ALTER TABLE user_accounts
          DROP COLUMN IF EXISTS logo_url,
          DROP COLUMN IF EXISTS last_name,
          DROP COLUMN IF EXISTS first_name;
      END IF;
      IF to_regclass('public.master_admin_users') IS NOT NULL THEN
        ALTER TABLE master_admin_users
          DROP COLUMN IF EXISTS logo_url,
          DROP COLUMN IF EXISTS last_name,
          DROP COLUMN IF EXISTS first_name;
      END IF;
      IF to_regclass('public.admin_users') IS NOT NULL THEN
        ALTER TABLE admin_users
          DROP COLUMN IF EXISTS logo_url,
          DROP COLUMN IF EXISTS last_name,
          DROP COLUMN IF EXISTS first_name;
      END IF;
    END $$;

    DROP TABLE IF EXISTS app_settings;
  `);
}
