import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

import * as argon2 from 'argon2';

import { env } from '@/config/env.js';
import { query, queryOne } from '@/db/query.js';
import { logger } from '@/lib/logger.js';

/**
 * The initial password of an administrator-created account, kept only so the
 * onboarding email can show it.
 *
 * The plaintext exists in memory during the create request. It is stored
 * ENCRYPTED (AES-256-GCM) in onboarding_initial_credentials, decrypted only at
 * send time, and deleted once the email is SENT or the entry expires. It is
 * never written in plaintext, never logged, and never read back from the
 * password hash. Before use it is checked against the account's current hash,
 * so a password changed since creation (reset, edit) is never emailed.
 *
 * Every function here is best effort: a failure is logged without the secret
 * and means "no password in the email", never a failed account creation or a
 * failed send.
 */

/** How long an unsent initial password is kept. */
export const CREDENTIAL_TTL_DAYS = 14;

const VERSION = 'v1';
const IV_BYTES = 12;
const KEY_BYTES = 32;

let cachedKey: Buffer | null = null;
let warnedDerivedKey = false;

function parseKey(raw: string): Buffer | null {
  const value = raw.trim();
  if (!value) return null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, 'hex');
  const decoded = Buffer.from(value, 'base64');
  return decoded.length === KEY_BYTES ? decoded : null;
}

function encryptionKey(): Buffer {
  if (cachedKey) return cachedKey;
  const configured = parseKey(env.ONBOARDING_CREDENTIAL_KEY);
  if (configured) {
    cachedKey = configured;
    return cachedKey;
  }
  if (env.ONBOARDING_CREDENTIAL_KEY.trim()) {
    throw new Error('ONBOARDING_CREDENTIAL_KEY must be 32 bytes, as 64 hex characters or base64.');
  }
  if (!warnedDerivedKey) {
    warnedDerivedKey = true;
    logger.warn('[Onboarding] ONBOARDING_CREDENTIAL_KEY is not set; deriving the credential key from JWT_SECRET');
  }
  cachedKey = Buffer.from(
    hkdfSync('sha256', env.JWT_SECRET, 'hms-onboarding-credential', 'onboarding-initial-password', KEY_BYTES),
  );
  return cachedKey;
}

/** `v1.<iv>.<tag>.<ciphertext>`, base64url parts. The account id is bound in as associated data. */
export function encryptCredential(plain: string, accountId: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(Buffer.from(accountId, 'utf8'));
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [VERSION, iv, cipher.getAuthTag(), body].map(p => (typeof p === 'string' ? p : p.toString('base64url'))).join('.');
}

/** Throws if the value was tampered with, belongs to another account, or the key changed. */
export function decryptCredential(sealed: string, accountId: string): string {
  const [version, iv, tag, body] = sealed.split('.');
  if (version !== VERSION || !iv || !tag || body === undefined) throw new Error('Unrecognised credential format');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(iv, 'base64url'));
  decipher.setAAD(Buffer.from(accountId, 'utf8'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
}

function errorCode(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

function logFailure(err: unknown, accountId: string, action: string): void {
  // Never the secret: only the account, the action and the error class/code.
  logger.warn(
    {
      accountId,
      code: errorCode(err),
      error: err instanceof Error ? err.name : 'Error',
      missingTable: errorCode(err) === '42P01',
    },
    `[Onboarding] Could not ${action} the initial password for the onboarding email`,
  );
}

/** Keep the initial password (encrypted) until the onboarding email goes out. */
export async function storeInitialCredential(accountId: string, password: string): Promise<void> {
  if (!password) return;
  try {
    await query(
      `INSERT INTO onboarding_initial_credentials (user_account_id, ciphertext, expires_at)
       VALUES ($1::uuid, $2, now() + make_interval(days => $3::int))
       ON CONFLICT (user_account_id) DO UPDATE
       SET ciphertext = EXCLUDED.ciphertext, created_at = now(), expires_at = EXCLUDED.expires_at`,
      [accountId, encryptCredential(password, accountId), CREDENTIAL_TTL_DAYS],
    );
  } catch (err) {
    logFailure(err, accountId, 'store');
  }
}

/**
 * An administrator set a new password before the onboarding email went out:
 * keep the email in step with it. Does nothing once the email has been sent
 * (no entry is held then), so later password changes are never stored.
 */
export async function replaceInitialCredentialIfHeld(accountId: string, password: string): Promise<void> {
  if (!password) return;
  try {
    await query(
      `UPDATE onboarding_initial_credentials
       SET ciphertext = $2, created_at = now(), expires_at = now() + make_interval(days => $3::int)
       WHERE user_account_id = $1::uuid`,
      [accountId, encryptCredential(password, accountId), CREDENTIAL_TTL_DAYS],
    );
  } catch (err) {
    logFailure(err, accountId, 'update');
  }
}

export async function deleteInitialCredential(accountId: string): Promise<void> {
  try {
    await query(`DELETE FROM onboarding_initial_credentials WHERE user_account_id::text = $1`, [accountId]);
  } catch (err) {
    logFailure(err, accountId, 'delete');
  }
}

/** Drop entries whose onboarding email never went out in time. */
export async function purgeExpiredCredentials(): Promise<void> {
  try {
    await query(`DELETE FROM onboarding_initial_credentials WHERE expires_at <= now()`, []);
  } catch (err) {
    if (errorCode(err) !== '42P01') logFailure(err, '-', 'purge expired');
  }
}

/**
 * The initial password for the onboarding email, or null when there is none to
 * show: none held, expired, undecryptable, or no longer the account's password
 * (an entry that fails that check is discarded).
 */
export async function loadInitialCredential(accountId: string): Promise<string | null> {
  let row: { ciphertext: string; password_hash: string | null } | null;
  try {
    row = await queryOne<{ ciphertext: string; password_hash: string | null }>(
      `SELECT c.ciphertext, ua.password_hash
       FROM onboarding_initial_credentials c
       JOIN user_accounts ua ON ua.id = c.user_account_id
       WHERE c.user_account_id::text = $1 AND c.expires_at > now()`,
      [accountId],
    );
  } catch (err) {
    logFailure(err, accountId, 'load');
    return null;
  }
  if (!row) return null;

  let plain: string;
  try {
    plain = decryptCredential(row.ciphertext, accountId);
  } catch (err) {
    logFailure(err, accountId, 'decrypt');
    await deleteInitialCredential(accountId);
    return null;
  }

  const stillCurrent = row.password_hash
    ? await argon2.verify(row.password_hash, plain).catch(() => false)
    : false;
  if (!stillCurrent) {
    await deleteInitialCredential(accountId);
    return null;
  }
  return plain;
}

/** For tests. */
export function resetCredentialKeyForTests(): void {
  cachedKey = null;
  warnedDerivedKey = false;
}
