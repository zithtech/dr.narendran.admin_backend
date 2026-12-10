import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Password reset tokens for the tenant/admin "forgot password" flow.
 *
 * Adopts the schema that TenantAuthService.initResetTokensTable used to create
 * at runtime on every reset request. Databases that already served a reset
 * request have the table and indexes; IF NOT EXISTS makes this a no-op there.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email varchar(255) NOT NULL,
      token varchar(255) NOT NULL UNIQUE,
      user_id uuid,
      account_table varchar(50),
      expires_at timestamp with time zone NOT NULL,
      used boolean NOT NULL DEFAULT false,
      created_at timestamp with time zone NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_token ON password_reset_tokens(token);
    CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_email ON password_reset_tokens(lower(email));
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DROP TABLE IF EXISTS password_reset_tokens;`);
}
