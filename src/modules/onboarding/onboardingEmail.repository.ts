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
  /** Other tracking keys for the same person (a patient's own record), so a
      person who first signed in under one key is never emailed again under
      another. */
  aliases?: { source: AccountSource; id: string }[];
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
    const linkedPatient = await tryOne(
      `SELECT id::text AS id FROM patients WHERE user_account_id::text = $1 LIMIT 1`,
      [id],
    );
    const linkedPatientId = text(linkedPatient?.['id']);
    return {
      source: 'user_accounts',
      id,
      email: text(profile?.['email']) ?? text(ua['username']),
      name: text(profile?.['name']),
      username: text(ua['username']),
      role: text(ua['role']),
      aliases: linkedPatientId ? [{ source: 'patients', id: linkedPatientId }] : [],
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
    `SELECT id::text AS id, email, name, phone, user_account_id::text AS user_account_id
     FROM patients WHERE id::text = $1 LIMIT 1`,
    [id],
  );
  if (patient) {
    /* A patient with a login account is tracked under that account, the same
       key the Patients and User Accounts tables read. */
    const linkedAccountId = text(patient['user_account_id']);
    if (linkedAccountId) {
      const linked = await findAccountById(linkedAccountId);
      if (linked?.source === 'user_accounts') return linked;
    }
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

/* ── Admin status view ─────────────────────────────────────────────────────

   One row per entity in the table the admin is looking at. Every person has
   one canonical tracking key: their login account (user_accounts), or for a
   patient without one, the patient record they sign in with by OTP. The
   doctor and patient apps' backend records first logins under the same key.
   When an older record exists under the other key, the most advanced status
   wins, so a table never shows two conflicting states for one person. */

export type OnboardingScope = 'patients' | 'doctors' | 'user_accounts';

export interface OnboardingStatusRow {
  entityId: string;
  hasLoginAccount: boolean;
  /** Canonical tracking key; null when the person cannot sign in (doctor without an account). */
  keySource: AccountSource | null;
  keyId: string | null;
  recordId: string | null;
  accountSource: AccountSource | null;
  accountId: string | null;
  status: OnboardingStatus | null;
  attempts: number;
  lastError: string | null;
  recipientEmail: string | null;
  sentAt: string | null;
  updatedAt: string | null;
  nextAttemptAt: string | null;
  lockedAt: string | null;
  /** Patients only: the email on this patient's own record. */
  patientEmail?: string | null;
  /** Patients only: the linked login account's username (may itself be an email). */
  accountUsername?: string | null;
}

/* Written out in full per table: SQL is never assembled from pieces. */
const STATUS_SQL: Record<OnboardingScope, string> = {
  user_accounts: `
    SELECT ua.id::text AS entity_id, true AS has_login_account,
            'user_accounts' AS key_source, ua.id::text AS key_id,
            o.id::text AS record_id, o.account_source, o.account_id, o.status, o.attempts,
            o.last_error, o.recipient_email, o.sent_at, o.updated_at, o.next_attempt_at, o.locked_at
    FROM user_accounts ua
    LEFT JOIN user_onboarding_emails o
      ON o.account_source = 'user_accounts' AND o.account_id = ua.id::text
    WHERE ($1::text IS NULL OR ua.id::text = $1)`,
  doctors: `
    SELECT d.id::text AS entity_id, (d.user_account_id IS NOT NULL) AS has_login_account,
            CASE WHEN d.user_account_id IS NULL THEN NULL ELSE 'user_accounts' END AS key_source,
            d.user_account_id::text AS key_id,
            o.id::text AS record_id, o.account_source, o.account_id, o.status, o.attempts,
            o.last_error, o.recipient_email, o.sent_at, o.updated_at, o.next_attempt_at, o.locked_at
    FROM doctors d
    LEFT JOIN user_onboarding_emails o
      ON o.account_source = 'user_accounts' AND o.account_id = d.user_account_id::text
    WHERE ($1::text IS NULL OR d.id::text = $1)`,
  patients: `
    SELECT p.id::text AS entity_id, true AS has_login_account,
            CASE WHEN p.user_account_id IS NULL THEN 'patients' ELSE 'user_accounts' END AS key_source,
            COALESCE(p.user_account_id::text, p.id::text) AS key_id,
            o.id::text AS record_id, o.account_source, o.account_id, o.status, o.attempts,
            o.last_error, o.recipient_email, o.sent_at, o.updated_at, o.next_attempt_at, o.locked_at,
            p.email AS patient_email, pua.username AS account_username
    FROM patients p
    LEFT JOIN user_accounts pua ON pua.id = p.user_account_id
    LEFT JOIN LATERAL (
      SELECT * FROM user_onboarding_emails x
      WHERE (x.account_source = 'user_accounts' AND x.account_id = p.user_account_id::text)
         OR (x.account_source = 'patients' AND x.account_id = p.id::text)
      ORDER BY CASE x.status WHEN 'SENT' THEN 0 WHEN 'SENDING' THEN 1 WHEN 'PENDING' THEN 2
                             WHEN 'FAILED' THEN 3 ELSE 4 END,
               (x.account_source = 'user_accounts') DESC
      LIMIT 1
    ) o ON true
    WHERE ($1::text IS NULL OR p.id::text = $1)`,
};

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  return text(value);
}

/** Status of every entity in a table, or of one entity when `entityId` is given. */
export async function listStatuses(
  scope: OnboardingScope,
  entityId: string | null = null,
): Promise<OnboardingStatusRow[]> {
  const rows = await query<Row>(STATUS_SQL[scope], [entityId]);
  return rows.map(row => ({
    entityId: String(row['entity_id']),
    hasLoginAccount: Boolean(row['has_login_account']),
    keySource: (text(row['key_source']) as AccountSource | null) ?? null,
    keyId: text(row['key_id']),
    recordId: text(row['record_id']),
    accountSource: (text(row['account_source']) as AccountSource | null) ?? null,
    accountId: text(row['account_id']),
    status: (text(row['status']) as OnboardingStatus | null) ?? null,
    attempts: Number(row['attempts'] ?? 0),
    lastError: text(row['last_error']),
    recipientEmail: text(row['recipient_email']),
    sentAt: iso(row['sent_at']),
    updatedAt: iso(row['updated_at']),
    nextAttemptAt: iso(row['next_attempt_at']),
    lockedAt: iso(row['locked_at']),
    ...(scope === 'patients'
      ? { patientEmail: text(row['patient_email']), accountUsername: text(row['account_username']) }
      : {}),
  }));
}

/**
 * Claim a record for an administrator's send (single or bulk). It ignores the
 * automatic back-off and attempt cap, and also takes SKIPPED (accounts that
 * existed before the feature) and stale SENDING rows. It never takes SENT,
 * and only one caller can move a row to SENDING, so two clicks, a bulk run
 * and a login racing each other cannot send twice.
 */
export async function claimForManualSend(
  source: AccountSource,
  accountId: string,
  recipientEmail: string,
  staleLockMinutes: number,
): Promise<OnboardingRecord | null> {
  const row = await queryOne<Row>(
    `UPDATE user_onboarding_emails
     SET status = 'SENDING',
         attempts = attempts + 1,
         recipient_email = $3,
         last_error = NULL,
         locked_at = now(),
         next_attempt_at = NULL,
         updated_at = now()
     WHERE account_source = $1
       AND account_id = $2
       AND (
         status IN ('PENDING', 'FAILED', 'SKIPPED')
         OR (status = 'SENDING' AND locked_at < now() - make_interval(mins => $4::int))
       )
     RETURNING id::text AS id, status, attempts, recipient_email`,
    [source, accountId, recipientEmail, staleLockMinutes],
  );
  return toRecord(row);
}

/** A queued first login whose person was already onboarded under their other key. */
export async function markSkipped(recordId: string, reason: string): Promise<void> {
  await query(
    `UPDATE user_onboarding_emails
     SET status = 'SKIPPED', last_error = $2, next_attempt_at = NULL, locked_at = NULL, updated_at = now()
     WHERE id::text = $1 AND status IN ('PENDING', 'FAILED')`,
    [recordId, reason],
  );
}

/** Keep a queued first login waiting (e.g. no email address yet) and look again later. */
export async function deferPending(recordId: string, reason: string, retryInSeconds: number): Promise<void> {
  await query(
    `UPDATE user_onboarding_emails
     SET last_error = $2, next_attempt_at = now() + make_interval(secs => $3::int), updated_at = now()
     WHERE id::text = $1 AND status = 'PENDING'`,
    [recordId, reason, retryInSeconds],
  );
}

export interface QueuedOnboarding {
  accountSource: AccountSource;
  accountId: string;
}

/**
 * Work for the background worker: first logins recorded by either backend
 * (PENDING), automatic retries that are due (FAILED under the attempt cap),
 * and sends abandoned mid-way by a crashed process (stale SENDING).
 */
export async function listDueForWorker(
  limit: number,
  maxAttempts: number,
  staleLockMinutes: number,
): Promise<QueuedOnboarding[]> {
  const rows = await query<Row>(
    `SELECT account_source, account_id
     FROM user_onboarding_emails
     WHERE (status = 'PENDING' AND (next_attempt_at IS NULL OR next_attempt_at <= now()))
        OR (status = 'FAILED' AND attempts < $2 AND next_attempt_at IS NOT NULL AND next_attempt_at <= now())
        OR (status = 'SENDING' AND locked_at < now() - make_interval(mins => $3::int))
     ORDER BY updated_at
     LIMIT $1`,
    [limit, maxAttempts, staleLockMinutes],
  );
  return rows.map(row => ({
    accountSource: String(row['account_source']) as AccountSource,
    accountId: String(row['account_id']),
  }));
}

export type BulkCategory = 'patients' | 'doctors' | 'user_accounts';

export interface BulkCandidate {
  keySource: AccountSource;
  keyId: string;
  category: BulkCategory;
  /** Patients only: the email on the patient's own record. */
  patientEmail?: string | null;
  /** Patients only: the login account's username, if the patient has one. */
  accountUsername?: string | null;
}

/**
 * Everyone who can sign in and has not been sent the onboarding email: one
 * entry per canonical key, so a person in two tables is counted once. People
 * already SENT, or with a send in progress, are excluded. A login account is
 * categorised by what it is linked to (doctor, patient, or other user).
 */
export async function listBulkCandidates(staleLockMinutes: number): Promise<BulkCandidate[]> {
  const rows = await query<Row>(
    `WITH keys AS (
       SELECT 'user_accounts' AS key_source, ua.id::text AS key_id,
              CASE
                WHEN EXISTS (SELECT 1 FROM doctors d WHERE d.user_account_id = ua.id) THEN 'doctors'
                WHEN EXISTS (SELECT 1 FROM patients p WHERE p.user_account_id = ua.id) THEN 'patients'
                ELSE 'user_accounts'
              END AS category,
              ua.created_at,
              (SELECT p.email FROM patients p
               WHERE p.user_account_id = ua.id
               ORDER BY (NULLIF(btrim(p.email), '') IS NULL), p.updated_at DESC NULLS LAST
               LIMIT 1) AS patient_email,
              ua.username AS account_username
       FROM user_accounts ua
       UNION ALL
       SELECT 'patients', p.id::text, 'patients', p.created_at, p.email, NULL
       FROM patients p
       WHERE p.user_account_id IS NULL
     )
     SELECT k.key_source, k.key_id, k.category, k.patient_email, k.account_username
     FROM keys k
     LEFT JOIN user_onboarding_emails o
       ON o.account_source = k.key_source AND o.account_id = k.key_id
     WHERE (o.id IS NULL
        OR o.status IN ('PENDING', 'FAILED', 'SKIPPED')
        OR (o.status = 'SENDING' AND o.locked_at < now() - make_interval(mins => $1::int)))
       AND NOT EXISTS (
         SELECT 1 FROM patients p
         JOIN user_onboarding_emails pe
           ON pe.account_source = 'patients' AND pe.account_id = p.id::text AND pe.status = 'SENT'
         WHERE k.key_source = 'user_accounts' AND p.user_account_id::text = k.key_id
       )
     ORDER BY k.created_at`,
    [staleLockMinutes],
  );
  return rows.map(row => {
    const category = String(row['category']) as BulkCategory;
    return {
      keySource: String(row['key_source']) as AccountSource,
      keyId: String(row['key_id']),
      category,
      ...(category === 'patients'
        ? { patientEmail: text(row['patient_email']), accountUsername: text(row['account_username']) }
        : {}),
    };
  });
}
