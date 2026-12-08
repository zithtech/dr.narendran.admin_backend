import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Tracks the one-time onboarding (welcome) email sent on a user's first
 * successful login.
 *
 * One row per account, keyed by (account_source, account_id): HMS accounts
 * live in several tables (user_accounts, admin_users, master_admin_users,
 * tenant_admin_master_login, users, patients), so the source table is part of
 * the identity. The UNIQUE constraint is what makes "send only once" hold
 * under concurrent logins - a second login cannot create a second row, and the
 * service claims the row with a conditional UPDATE before sending.
 *
 * status:
 *   PENDING  - first login seen, email not yet attempted
 *   SENDING  - claimed by one request; locked_at guards against a crashed send
 *   SENT     - delivered to the SMTP server; never sent again
 *   FAILED   - last attempt failed; retried on a later login after next_attempt_at
 *   SKIPPED  - account existed before this feature; never emailed
 *
 * tenant_id and the tenant isolation policy are added automatically by the
 * trg_enforce_tenant_isolation event trigger (migration 1803100000000).
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS user_onboarding_emails (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      account_source  varchar(64)  NOT NULL,
      account_id      varchar(255) NOT NULL,
      recipient_email varchar(254),
      status          varchar(16)  NOT NULL DEFAULT 'PENDING',
      attempts        integer      NOT NULL DEFAULT 0,
      last_error      text,
      first_login_at  timestamptz  NOT NULL DEFAULT now(),
      next_attempt_at timestamptz,
      locked_at       timestamptz,
      sent_at         timestamptz,
      created_at      timestamptz  NOT NULL DEFAULT now(),
      updated_at      timestamptz  NOT NULL DEFAULT now(),
      CONSTRAINT user_onboarding_emails_account_unique UNIQUE (account_source, account_id),
      CONSTRAINT user_onboarding_emails_status_check
        CHECK (status IN ('PENDING', 'SENDING', 'SENT', 'FAILED', 'SKIPPED'))
    );

    CREATE INDEX IF NOT EXISTS idx_user_onboarding_emails_status
      ON user_onboarding_emails (status, next_attempt_at);
  `);

  /* Accounts that already exist have logged in before (or were provisioned
     before this feature), so they are not "new users". Mark them SKIPPED so
     deploying this does not email the whole user base on their next login.
     Each source table is optional in some environments, hence the guards. */
  pgm.sql(`
    DO $$
    BEGIN
      IF to_regclass('public.user_accounts') IS NOT NULL THEN
        INSERT INTO user_onboarding_emails (account_source, account_id, status, last_error)
        SELECT 'user_accounts', id::text, 'SKIPPED', 'Existing account before onboarding emails were introduced'
        FROM user_accounts
        ON CONFLICT (account_source, account_id) DO NOTHING;
      END IF;

      IF to_regclass('public.admin_users') IS NOT NULL THEN
        INSERT INTO user_onboarding_emails (account_source, account_id, status, last_error)
        SELECT 'admin_users', id::text, 'SKIPPED', 'Existing account before onboarding emails were introduced'
        FROM admin_users
        ON CONFLICT (account_source, account_id) DO NOTHING;
      END IF;

      IF to_regclass('public.master_admin_users') IS NOT NULL THEN
        INSERT INTO user_onboarding_emails (account_source, account_id, status, last_error)
        SELECT 'master_admin_users', id::text, 'SKIPPED', 'Existing account before onboarding emails were introduced'
        FROM master_admin_users
        ON CONFLICT (account_source, account_id) DO NOTHING;
      END IF;

      IF to_regclass('public.tenant_admin_master_login') IS NOT NULL THEN
        INSERT INTO user_onboarding_emails (account_source, account_id, status, last_error)
        SELECT 'tenant_admin_master_login', id::text, 'SKIPPED', 'Existing account before onboarding emails were introduced'
        FROM tenant_admin_master_login
        ON CONFLICT (account_source, account_id) DO NOTHING;
      END IF;

      IF to_regclass('public.users') IS NOT NULL THEN
        INSERT INTO user_onboarding_emails (account_source, account_id, status, last_error)
        SELECT 'users', id::text, 'SKIPPED', 'Existing account before onboarding emails were introduced'
        FROM users
        ON CONFLICT (account_source, account_id) DO NOTHING;
      END IF;

      IF to_regclass('public.patients') IS NOT NULL THEN
        INSERT INTO user_onboarding_emails (account_source, account_id, status, last_error)
        SELECT 'patients', id::text, 'SKIPPED', 'Existing account before onboarding emails were introduced'
        FROM patients
        ON CONFLICT (account_source, account_id) DO NOTHING;
      END IF;
    END $$;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DROP TABLE IF EXISTS user_onboarding_emails;`);
}
