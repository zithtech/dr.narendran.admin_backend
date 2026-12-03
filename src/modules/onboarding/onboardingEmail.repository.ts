import { query, queryOne } from '@/db/query.js';

/**
 * SQL for the one-time onboarding email.
 *
 * Every statement is static and parameterised. Account lookups are wrapped
 * per table because not every environment has every account table; a missing
 * table must read as "not found here", never as a failed login.
 */

export type AccountSource =
  | 'user_accounts'
  | 'admin_users'
  | 'master_admin_users'
  | 'tenant_admin_master_login'
  | 'users'
  | 'patients';

export type OnboardingStatus = 'PENDING' | 'SENDING' | 'SENT' | 'FAILED' | 'SKIPPED';

/** What the onboarding email needs to know about the account that logged in. */
export interface OnboardingAccount {
  source: AccountSource;
  id: string;
  email: string | null;
  name: string | null;
  username: string | null;
  role: string | null;
}

export interface OnboardingRecord {
  id: string;
  status: OnboardingStatus;
  attempts: number;
  recipientEmail: string | null;
}

type Row = Record<string, unknown>;

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function tryOne(sql: string, params: readonly unknown[]): Promise<Row | null> {
  try {
    return await queryOne<Row>(sql, params);
  } catch {
    return null;
  }
}

/**
 * Resolve the account behind an authenticated user id, in the same order the
 * login paths check their tables. user_accounts has no email column, so the
 * address comes from the linked doctor / patient / staff profile, or from the
 * username when the username is itself an email address.
 */
export async function findAccountById(userId: string): Promise<OnboardingAccount | null> {
  const id = String(userId);

  const ua = await tryOne(
    `SELECT id::text AS id, username, role
     FROM user_accounts
     WHERE id::text = $1
     LIMIT 1`,
    [id],
  );
  if (ua) {
    const profile =
      (await tryOne(
        `SELECT email, name FROM doctors WHERE user_account_id::text = $1 LIMIT 1`,
        [id],
      )) ??
      (await tryOne(
        `SELECT email, name FROM patients WHERE user_account_id::text = $1 LIMIT 1`,
        [id],
      )) ??
      (await tryOne(
        `SELECT email, name FROM hospital_staff
         WHERE email IS NOT NULL AND lower(email) = lower($1)
         LIMIT 1`,
        [text(ua['username']) ?? ''],
      ));
    return {
      source: 'user_accounts',
      id,
      email: text(profile?.['email']) ?? text(ua['username']),
      name: text(profile?.['name']),
      username: text(ua['username']),
      role: text(ua['role']),
    };
  }

  const admin = await tryOne(
    `SELECT id::text AS id, username, role FROM admin_users WHERE id::text = $1 LIMIT 1`,
    [id],
  );
  if (admin) {
    return {
      source: 'admin_users',
      id,
      email: text(admin['username']),
      name: null,
      username: text(admin['username']),
      role: text(admin['role']),
    };
  }

  const master = await tryOne(
    `SELECT id::text AS id, email, name, role FROM master_admin_users WHERE id::text = $1 LIMIT 1`,
    [id],
  );
  if (master) {
    return {
      source: 'master_admin_users',
      id,
      email: text(master['email']),
      name: text(master['name']),
      username: text(master['email']) ?? text(master['name']),
      role: text(master['role']) ?? 'SUPER_ADMIN',
    };
  }

  const tenantAdmin = await tryOne(
    `SELECT id::text AS id, username, role FROM tenant_admin_master_login WHERE id::text = $1 LIMIT 1`,
    [id],
  );
  if (tenantAdmin) {
    return {
      source: 'tenant_admin_master_login',
      id,
      email: text(tenantAdmin['username']),
      name: null,
      username: text(tenantAdmin['username']),
      role: text(tenantAdmin['role']) ?? 'ADMIN',
    };
  }

  const appUser = await tryOne(
    `SELECT id::text AS id, email, full_name, role::text AS role
     FROM users
     WHERE id::text = $1 AND deleted_at IS NULL
     LIMIT 1`,
    [id],
  );
  if (appUser) {
    return {
      source: 'users',
      id,
      email: text(appUser['email']),
      name: text(appUser['full_name']),
      username: text(appUser['email']),
      role: text(appUser['role']),
    };
  }

  const patient = await tryOne(
    `SELECT id::text AS id, email, name, phone FROM patients WHERE id::text = $1 LIMIT 1`,
    [id],
  );
  if (patient) {
    return {
      source: 'patients',
      id,
      email: text(patient['email']),
      name: text(patient['name']),
      username: text(patient['phone']),
      role: 'patient',
    };
  }

  return null;
}

function toRecord(row: Row | null): OnboardingRecord | null {
  if (!row) return null;
  return {
    id: String(row['id']),
    status: row['status'] as OnboardingStatus,
    attempts: Number(row['attempts'] ?? 0),
    recipientEmail: text(row['recipient_email']),
  };
}

export async function findRecord(
  source: AccountSource,
  accountId: string,
): Promise<OnboardingRecord | null> {
  const row = await queryOne<Row>(
    `SELECT id::text AS id, status, attempts, recipient_email
     FROM user_onboarding_emails
     WHERE account_source = $1 AND account_id = $2`,
    [source, accountId],
  );
  return toRecord(row);
}

/** Records the first login. A concurrent or repeated login is a no-op. */
export async function insertPending(
  source: AccountSource,
  accountId: string,
  recipientEmail: string,
): Promise<void> {
  await query(
    `INSERT INTO user_onboarding_emails (account_source, account_id, recipient_email, status)
     VALUES ($1, $2, $3, 'PENDING')
     ON CONFLICT (account_source, account_id) DO NOTHING`,
    [source, accountId, recipientEmail],
  );
}

/**
 * Atomically take the right to send. Exactly one caller gets the row back:
 * the UPDATE re-checks the status under the row lock, so two logins racing
 * here cannot both move it to SENDING. A SENDING row whose lock is older than
 * `staleLockMinutes` (process died mid-send) becomes claimable again.
 */
export async function claimForSending(
  source: AccountSource,
  accountId: string,
  recipientEmail: string,
  maxAttempts: number,
  staleLockMinutes: number,
): Promise<OnboardingRecord | null> {
  const row = await queryOne<Row>(
    `UPDATE user_onboarding_emails
     SET status = 'SENDING',
         attempts = attempts + 1,
         recipient_email = $3,
         locked_at = now(),
         updated_at = now()
     WHERE account_source = $1
       AND account_id = $2
       AND attempts < $4
       AND (
         (status IN ('PENDING', 'FAILED') AND (next_attempt_at IS NULL OR next_attempt_at <= now()))
         OR (status = 'SENDING' AND locked_at < now() - make_interval(mins => $5::int))
       )
     RETURNING id::text AS id, status, attempts, recipient_email`,
    [source, accountId, recipientEmail, maxAttempts, staleLockMinutes],
  );
  return toRecord(row);
}

export async function markSent(recordId: string): Promise<void> {
  await query(
    `UPDATE user_onboarding_emails
     SET status = 'SENT', sent_at = now(), last_error = NULL,
         next_attempt_at = NULL, locked_at = NULL, updated_at = now()
     WHERE id::text = $1 AND status = 'SENDING'`,
    [recordId],
  );
}

export async function markFailed(
  recordId: string,
  error: string,
  retryInSeconds: number,
): Promise<void> {
  await query(
    `UPDATE user_onboarding_emails
     SET status = 'FAILED', last_error = $2,
         next_attempt_at = now() + make_interval(secs => $3::int),
         locked_at = NULL, updated_at = now()
     WHERE id::text = $1 AND status = 'SENDING'`,
    [recordId, error, retryInSeconds],
  );
}
