import { type Queryable, withTransaction } from '@/db/query.js';
import { toMobile } from '@/lib/phone.js';

/** Argon2 hash no password matches: these accounts sign in by OTP only. */
const OTP_ONLY_HASH =
  '$argon2id$v=19$m=19456,p=1,t=2$hD4wNp1vhAR0UgIku42HhQ$T4kcMF+8f8XsjChdbrICBIn6cVMAVkd0c2wRp9Y50w8';

/** Patient logins whose username is this mobile number, in any stored format. */
const FIND_ACCOUNTS_SQL = `
  SELECT u.id,
         UPPER(u.status) = 'ACTIVE' AS active,
         EXISTS (SELECT 1 FROM patients p WHERE p.user_account_id = u.id) AS linked
  FROM user_accounts u
  WHERE LOWER(u.role) = 'patient'
    AND u.username ~ '^[0-9+(). -]+$'
    AND u.username !~ '^ *[+](?!91)'
    AND REGEXP_REPLACE(u.username, '[^0-9]', '', 'g') IN ($1::text, '0' || $1::text, '91' || $1::text)
    AND NOT EXISTS (SELECT 1 FROM doctors d WHERE d.user_account_id = u.id)
  ORDER BY linked DESC, active DESC, u.created_at, u.id`;

interface AccountRow extends Record<string, unknown> {
  id: string;
  active: boolean;
  linked: boolean;
}

/** Serialises work on one number; same key the admin patient form locks on. */
async function lockMobile(tx: Queryable, mobile: string): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    `patient_phone_+91${mobile}`,
  ]);
}

/**
 * Creates an OTP-only patient login. The plain number may already be a
 * doctor's username, and some queries match `doctors.phone` to a username, so
 * a form that a doctor uses is skipped in favour of the next one.
 */
async function createAccount(
  tx: Queryable,
  mobile: string,
): Promise<string | null> {
  for (const username of [mobile, `+91${mobile}`, `+91 ${mobile}`]) {
    const created = await tx.queryOne<{ id: string }>(
      `INSERT INTO user_accounts (username, password_hash, role)
       SELECT $1::text, $2, 'PATIENT'
       WHERE NOT EXISTS (SELECT 1 FROM doctors WHERE phone = $1::text)
       ON CONFLICT (username) DO NOTHING
       RETURNING id`,
      [username, OTP_ONLY_HASH],
    );
    if (created) return created.id;
  }
  return null;
}

/** The patient login for a number, created if missing. Never a doctor's. */
export async function findOrCreatePatientAccount(
  phone: string,
): Promise<string | null> {
  const mobile = toMobile(phone);
  if (!mobile) return null;

  return withTransaction(async (tx) => {
    await lockMobile(tx, mobile);
    const [existing] = await tx.query<AccountRow>(FIND_ACCOUNTS_SQL, [mobile]);
    return existing ? existing.id : createAccount(tx, mobile);
  });
}

/**
 * Makes sure the patient who owns `phone` has a login, and returns its id.
 *
 * Patients added in the admin panel have no `user_account_id`, so without this
 * their OTP login lands on an account that cannot see their own record.
 *
 * Call ONLY after the OTP for `phone` has been verified: it grants access to
 * the patient's medical records. Returns null, changing nothing, when it is
 * not certain whose record it is (a number shared by several patients).
 */
export async function linkPatientAccount(phone: string): Promise<string | null> {
  const mobile = toMobile(phone);
  if (!mobile) return null;

  return withTransaction(async (tx) => {
    await lockMobile(tx, mobile);

    const patients = await tx.query<{
      id: string;
      user_account_id: string | null;
    }>(
      `SELECT id, user_account_id FROM patients
       WHERE REGEXP_REPLACE(phone, '[^0-9]', '', 'g') IN ($1::text, '0' || $1::text, '91' || $1::text)
         AND phone !~ '^ *[+](?!91)'
       LIMIT 2
       FOR UPDATE`,
      [mobile],
    );
    const patient = patients[0];
    if (!patient || patients.length > 1) return null;
    if (patient.user_account_id) return patient.user_account_id;

    const accounts = await tx.query<AccountRow>(FIND_ACCOUNTS_SQL, [mobile]);
    const free = accounts.find((account) => account.active && !account.linked);
    /* Accounts exist but none is usable (deactivated, or another patient's):
       leave that for an admin instead of creating a way around it. */
    if (!free && accounts.length > 0) return null;

    const accountId = free?.id ?? (await createAccount(tx, mobile));
    if (!accountId) return null;

    await tx.query(
      `UPDATE patients SET user_account_id = $1, updated_at = NOW()
       WHERE id = $2 AND user_account_id IS NULL`,
      [accountId, patient.id],
    );
    return accountId;
  });
}
