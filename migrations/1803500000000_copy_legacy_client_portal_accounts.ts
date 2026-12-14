import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Client-portal login and invitation-token verification moved from `admin_users`
 * to `client_portals`. Copy the existing portal accounts (admin_users rows with a
 * portal_token) so their credentials, invitation links and issued sessions keep
 * working. Ids, password hashes, status and tokens are preserved; administrator /
 * system roles are never copied. Idempotent (ON CONFLICT DO NOTHING) — the service
 * runs the same copy on first use, so it is safe either way.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS client_portals (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      portal_token TEXT UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  pgm.sql(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'admin_users' AND column_name = 'portal_token'
      ) AND EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'rbac_roles'
      ) THEN
        INSERT INTO client_portals (id, username, password_hash, role, status, portal_token, created_at, updated_at)
        SELECT CASE
                 WHEN au.id::text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   THEN au.id::text::uuid
                 ELSE gen_random_uuid()
               END,
               au.username,
               COALESCE(au.password_hash, ''),
               COALESCE(NULLIF(TRIM(au.role), ''), 'Client'),
               COALESCE(NULLIF(UPPER(TRIM(au.status::text)), ''), 'ACTIVE'),
               au.portal_token,
               now(),
               now()
        FROM admin_users au
        LEFT JOIN rbac_roles r ON LOWER(r.name) = LOWER(au.role)
        WHERE au.portal_token IS NOT NULL
          AND au.username IS NOT NULL
          AND UPPER(COALESCE(au.role, '')) NOT IN ('SUPER_ADMIN', 'SUPER ADMIN', 'SYSTEM ADMINISTRATOR')
          AND COALESCE(r.is_system_role, false) = false
        ON CONFLICT DO NOTHING;
      END IF;
    END
    $$;
  `);
}

export async function down(_pgm: MigrationBuilder): Promise<void> {
  // Copied accounts are live login records; leave them in place on rollback.
}
