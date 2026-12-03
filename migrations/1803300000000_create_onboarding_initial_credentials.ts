import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Holds an account's initial password, ENCRYPTED (AES-256-GCM, see
 * src/modules/onboarding/onboardingCredential.ts), from the moment an
 * administrator creates the account until its onboarding email is sent.
 *
 * Never plaintext. The row is deleted as soon as the email is SENT, when it
 * expires, or with the account (ON DELETE CASCADE). Kept apart from
 * user_onboarding_emails on purpose: a row there means "first login seen" to
 * the delivery worker, and creating an account must not trigger a send.
 *
 * tenant_id and the tenant isolation policy are added automatically by the
 * trg_enforce_tenant_isolation event trigger (migration 1803100000000).
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS onboarding_initial_credentials (
      user_account_id uuid PRIMARY KEY REFERENCES user_accounts(id) ON DELETE CASCADE,
      ciphertext      text        NOT NULL,
      created_at      timestamptz NOT NULL DEFAULT now(),
      expires_at      timestamptz NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_onboarding_initial_credentials_expires
      ON onboarding_initial_credentials (expires_at);
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DROP TABLE IF EXISTS onboarding_initial_credentials;`);
}
