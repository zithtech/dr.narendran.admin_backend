import { env } from '@/config/env.js';
import { logger } from '@/lib/logger.js';
import { settingsService } from '@/modules/settings/settings.service.js';
import {
  generateOnboardingEmailHtml,
  generateOnboardingEmailText,
  onboardingEmailSubject,
  type OnboardingLoginMethod,
} from '@/templates/onboardingEmail.js';
import { resolveAppBaseUrl } from '@/utils/portalUrl.js';

import { deleteInitialCredential, loadInitialCredential } from './onboardingCredential.js';
import { sendOnboardingMail } from './onboardingEmail.mailer.js';
import * as repository from './onboardingEmail.repository.js';

/**
 * One-time onboarding email on a user's first successful login.
 *
 * Login paths call `scheduleOnboardingEmail` AFTER credentials are verified
 * and the session/token is issued. It returns immediately and never throws:
 * the email runs on a later tick, so it cannot delay or fail a login, and the
 * login response is untouched.
 *
 * Once-only delivery rests on the database, not on process memory:
 *   1. INSERT ... ON CONFLICT DO NOTHING records the first login (one row per
 *      account, whatever the number of concurrent logins).
 *   2. A conditional UPDATE claims the row (PENDING/FAILED -> SENDING); only
 *      one request can win it, so only one email is sent.
 *   3. SENT is written only after the SMTP server accepts the message. A
 *      failure records FAILED with a back-off, and a later login retries,
 *      up to MAX_ATTEMPTS.
 */

export const MAX_ATTEMPTS = 5;
export const STALE_LOCK_MINUTES = 10;
const BASE_RETRY_SECONDS = 5 * 60;
const MAX_RETRY_SECONDS = 6 * 60 * 60;
const MAX_ERROR_LENGTH = 500;
const DEFAULT_HOSPITAL_NAME = 'Dr. Narendran HMS';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Stored on a queued first login that is waiting for an email address. */
export const NO_EMAIL_REASON = 'No registered email address';
const NO_EMAIL_RECHECK_SECONDS = 60 * 60;
const ALIAS_SKIP_REASON = 'Already onboarded under another record for the same person';

async function onboardedUnderAlias(account: repository.OnboardingAccount): Promise<boolean> {
  for (const alias of account.aliases ?? []) {
    const other = await repository.findRecord(alias.source, alias.id);
    if (other && (other.status === 'SENT' || other.status === 'SENDING')) return true;
    // A patient record that predates the feature means an existing patient.
    if (other?.status === 'SKIPPED' && account.source === 'user_accounts') return true;
  }
  return false;
}

export interface OnboardingLoginContext {
  /** Id of the account that just authenticated. */
  userId: string;
  /** Role reported by the login path, used when the account row has none. */
  role?: string | null;
  /** The email/username the user signed in with (never the password). */
  loginIdentifier?: string | null;
  loginMethod?: OnboardingLoginMethod;
  /** Origin header of the web login request, if any. */
  origin?: string | null;
}

export type OnboardingOutcome =
  | 'SENT'
  | 'FAILED'
  | 'ALREADY_HANDLED'
  | 'NOT_CLAIMED'
  | 'NO_EMAIL'
  | 'UNKNOWN_ACCOUNT';

export function isDeliverableEmail(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.length <= 254 && EMAIL_PATTERN.test(value.trim());
}

/** Who a patient's onboarding email goes to, worked out from the patient's own record. */
export interface PatientRecipient {
  /** The deliverable address, or null when there is none. */
  email: string | null;
  /** A registered address that is present but not a valid email. */
  invalid: string | null;
}

/**
 * A patient's registered email is the one on their own patient record. Only
 * when that is empty does their login username count, and only if it is an
 * email address. Never the email of a doctor or staff profile that happens to
 * share the login account: that is a different person's inbox.
 */
export function resolvePatientRecipient(
  patientEmail: string | null | undefined,
  accountUsername: string | null | undefined,
): PatientRecipient {
  const own = patientEmail?.trim() ?? '';
  if (own) {
    return isDeliverableEmail(own) ? { email: own, invalid: null } : { email: null, invalid: own };
  }
  const username = accountUsername?.trim() ?? '';
  if (isDeliverableEmail(username)) return { email: username, invalid: null };
  return { email: null, invalid: null };
}

const PHONE_PATTERN = /^\+?[\d\s()-]{7,20}$/;

/**
 * Accounts that sign in by mobile number and one-time code rather than a
 * password: patients tracked by their patient record, and accounts the
 * mobile apps created whose username is a phone number.
 */
export function isOtpOnlyAccount(account: Pick<repository.OnboardingAccount, 'source' | 'username'>): boolean {
  if (account.source === 'patients') return true;
  const username = account.username?.trim() ?? '';
  return account.source === 'user_accounts' && !username.includes('@') && PHONE_PATTERN.test(username);
}

/** 5 min, 10 min, 20 min ... capped at 6 h. */
export function retryDelaySeconds(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(BASE_RETRY_SECONDS * 2 ** exponent, MAX_RETRY_SECONDS);
}

/** Prefer the configured portal; otherwise trust the web origin only if CORS already allows it. */
export function resolvePortalUrl(origin?: string | null): string {
  const configured = env.HMS_PORTAL_URL.trim();
  if (configured) return configured.replace(/\/+$/, '');
  return resolveAppBaseUrl({ requestOrigin: origin || undefined });
}

function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, MAX_ERROR_LENGTH);
}

async function loadBranding(userId: string, portalUrl: string) {
  let hospitalName = DEFAULT_HOSPITAL_NAME;
  let logoUrl = `${portalUrl}/assets/brand-logo.png`;
  try {
    const branding = (await settingsService.getSettings(userId)) as {
      fullName?: string;
      firstName?: string;
      lastName?: string;
      logoUrl?: string;
    } | null;
    if (branding?.fullName && branding.fullName !== 'System Administrator') {
      hospitalName = branding.fullName;
    } else if (branding?.firstName && branding.firstName !== 'System') {
      hospitalName = [branding.firstName, branding.lastName].filter(Boolean).join(' ');
    }
    if (branding?.logoUrl?.trim()) logoUrl = branding.logoUrl.trim();
  } catch {
    // Branding is cosmetic; the defaults are fine.
  }
  return { hospitalName, logoUrl };
}

/**
 * Run the whole check-claim-send cycle for one login. Exported for tests and
 * for callers that want to await it; login paths use scheduleOnboardingEmail.
 */
export async function processOnboardingEmail(ctx: OnboardingLoginContext): Promise<OnboardingOutcome> {
  const account = await repository.findAccountById(ctx.userId);
  if (!account) return 'UNKNOWN_ACCOUNT';

  const existing = await repository.findRecord(account.source, account.id);
  if (existing && (existing.status === 'SENT' || existing.status === 'SKIPPED')) {
    return 'ALREADY_HANDLED';
  }
  /* The same person may already be onboarded under another key (a patient who
     first signed in by OTP before being given a login account). */
  if (await onboardedUnderAlias(account)) {
    // A queued first login for a person already onboarded: close it out.
    if (existing && (existing.status === 'PENDING' || existing.status === 'FAILED')) {
      await repository.markSkipped(existing.id, ALIAS_SKIP_REASON);
    }
    return 'ALREADY_HANDLED';
  }

  const recipient = account.email?.trim() ?? null;
  if (!isDeliverableEmail(recipient)) {
    /* Nothing is sent. A queued first login waits and is looked at again
       later, so the email still goes out once a registered address exists. */
    if (existing?.status === 'PENDING') {
      await repository.deferPending(existing.id, NO_EMAIL_REASON, NO_EMAIL_RECHECK_SECONDS);
    }
    logger.info(
      { accountSource: account.source, accountId: account.id },
      '[Onboarding] No registered email address; onboarding email not sent',
    );
    return 'NO_EMAIL';
  }

  if (!existing) {
    await repository.insertPending(account.source, account.id, recipient);
  }

  const claim = await repository.claimForSending(
    account.source,
    account.id,
    recipient,
    MAX_ATTEMPTS,
    STALE_LOCK_MINUTES,
  );
  if (!claim) return 'NOT_CLAIMED';

  return deliver(account, claim, recipient, ctx);
}

/**
 * Send the email for a claimed (SENDING) record and record the outcome:
 * SENT only once the SMTP server has accepted the message, FAILED otherwise.
 * Shared by the login path and the administrator's retry.
 */
async function deliver(
  account: repository.OnboardingAccount,
  claim: repository.OnboardingRecord,
  recipient: string,
  ctx: Omit<OnboardingLoginContext, 'userId'>,
): Promise<'SENT' | 'FAILED'> {
  const portalUrl = resolvePortalUrl(ctx.origin);
  const { hospitalName, logoUrl } = await loadBranding(account.id, portalUrl);
  /* The initial password set when an administrator created the account, if
     it is still held and still the account's password. Never logged. */
  const initialPassword = account.source === 'user_accounts' ? await loadInitialCredential(account.id) : null;
  const loginMethod: OnboardingLoginMethod = initialPassword
    ? 'password'
    : ctx.loginMethod === 'otp' || isOtpOnlyAccount(account)
      ? 'otp'
      : (ctx.loginMethod ?? 'password');
  const templateOptions = {
    name: account.name ?? account.username,
    role: account.role ?? ctx.role ?? null,
    loginIdentifier: ctx.loginIdentifier ?? account.username,
    loginMethod,
    initialPassword,
    portalUrl,
    supportEmail: env.SUPPORT_EMAIL.trim() || null,
    hospitalName,
    logoUrl,
  } as const;

  try {
    await sendOnboardingMail({
      to: recipient,
      fromName: hospitalName,
      subject: onboardingEmailSubject(hospitalName),
      html: generateOnboardingEmailHtml(templateOptions),
      text: generateOnboardingEmailText(templateOptions),
    });
  } catch (err) {
    const retryIn = retryDelaySeconds(claim.attempts);
    logger.error(
      {
        accountSource: account.source,
        accountId: account.id,
        attempt: claim.attempts,
        maxAttempts: MAX_ATTEMPTS,
        retryInSeconds: claim.attempts < MAX_ATTEMPTS ? retryIn : null,
        error: describeError(err),
      },
      '[Onboarding] Failed to send onboarding email',
    );
    await repository.markFailed(claim.id, describeError(err), retryIn);
    return 'FAILED';
  }

  /* The email is out. Recording it must not be lost to a transient DB error,
     or the stale-lock rule would allow a second send ten minutes later. */
  try {
    await repository.markSent(claim.id);
  } catch {
    await repository.markSent(claim.id);
  }
  // Delivered: the initial password is no longer needed anywhere.
  if (account.source === 'user_accounts') await deleteInitialCredential(account.id);
  logger.info(
    { accountSource: account.source, accountId: account.id, attempt: claim.attempts },
    '[Onboarding] Onboarding email sent',
  );
  return 'SENT';
}

/**
 * Fire-and-forget hook for login paths. Never throws and never rejects: an
 * unhandled rejection would take the process down (see server.ts).
 */
export function scheduleOnboardingEmail(ctx: OnboardingLoginContext): void {
  if (env.IS_TEST) return;
  try {
    setImmediate(() => {
      processOnboardingEmail(ctx).catch((err: unknown) => {
        logger.error(
          { userId: ctx.userId, error: describeError(err) },
          '[Onboarding] Onboarding email processing failed',
        );
      });
    });
  } catch (err) {
    logger.error({ userId: ctx.userId, error: describeError(err) }, '[Onboarding] Could not schedule onboarding email');
  }
}

/* ── Admin view: status per table row, and manual sends ───────────────── */

export type OnboardingDisplayStatus = 'SENT' | 'SENDING' | 'PENDING' | 'FAILED' | 'NOT_SENT' | 'NO_EMAIL';

export interface OnboardingStatusItem {
  entityId: string;
  status: OnboardingDisplayStatus;
  /** Why the email has not gone out, for NOT_SENT / PENDING. */
  detail: string | null;
  /** Plain-language failure category. Never the raw SMTP response. */
  failureReason: string | null;
  recipientEmail: string | null;
  attempts: number;
  lastAttemptAt: string | null;
  sentAt: string | null;
  nextRetryAt: string | null;
  /** An administrator may send (or resend after a failure) now. */
  canSend: boolean;
}

/**
 * Map a stored delivery error to a category an administrator can act on.
 * The raw message stays in the database and server logs for debugging; it can
 * carry SMTP server responses, so it never leaves the server.
 */
export function publicFailureReason(lastError: string | null): string {
  const message = lastError ?? '';
  if (/\b(535|534|530)\b|auth|credential|login|password/i.test(message)) {
    return 'The email server rejected the system sender credentials. Check the SMTP settings.';
  }
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|EAI_AGAIN|timed? ?out|connect|greeting|socket|TLS|SSL/i.test(message)) {
    return 'Could not connect to the email server.';
  }
  if (/\b(550|551|552|553|554)\b|recipient|mailbox|address|no such user|invalid/i.test(message)) {
    return 'The recipient email address was rejected.';
  }
  return 'The email could not be delivered.';
}

function isActivelySending(row: repository.OnboardingStatusRow, now = Date.now()): boolean {
  if (row.status !== 'SENDING') return false;
  const locked = row.lockedAt ? new Date(row.lockedAt).getTime() : 0;
  return now - locked < STALE_LOCK_MINUTES * 60_000;
}

export const NO_EMAIL_DETAIL = 'No registered email address. Add one to the patient record to send the onboarding email.';
export const INVALID_EMAIL_DETAIL = 'The registered email address is not valid. Correct it in the patient record.';

export function toStatusItem(row: repository.OnboardingStatusRow): OnboardingStatusItem {
  const item = baseStatusItem(row);
  /* Patients: whether the email can go out depends on the address on the
     patient's own record right now, not on what an earlier attempt used. */
  if (row.patientEmail === undefined || item.status === 'SENT' || item.status === 'SENDING') return item;
  const recipient = resolvePatientRecipient(row.patientEmail, row.accountUsername);
  if (recipient.email) return { ...item, recipientEmail: recipient.email };
  return {
    ...item,
    status: 'NO_EMAIL',
    detail: recipient.invalid ? INVALID_EMAIL_DETAIL : NO_EMAIL_DETAIL,
    failureReason: null,
    recipientEmail: recipient.invalid,
    nextRetryAt: null,
    canSend: false,
  };
}

function baseStatusItem(row: repository.OnboardingStatusRow): OnboardingStatusItem {
  const sendable = row.keySource !== null && row.status !== 'SENT' && !isActivelySending(row);
  const base = {
    entityId: row.entityId,
    detail: null,
    failureReason: null,
    recipientEmail: row.recipientEmail,
    attempts: row.attempts,
    lastAttemptAt: row.attempts > 0 ? row.updatedAt : null,
    sentAt: row.sentAt,
    nextRetryAt: null,
    canSend: sendable,
  };

  switch (row.status) {
    case 'SENT':
      return { ...base, status: 'SENT' };
    case 'SENDING':
      // A SENDING row whose process died is shown by its last real outcome: retryable.
      return isActivelySending(row)
        ? { ...base, status: 'SENDING', detail: 'Sending the welcome email' }
        : { ...base, status: 'PENDING', detail: 'The last send was interrupted; it can be sent again' };
    case 'PENDING':
      if (row.lastError === NO_EMAIL_REASON) {
        return { ...base, status: 'NOT_SENT', detail: 'No registered email address' };
      }
      return { ...base, status: 'PENDING', detail: 'First login recorded; the welcome email is queued' };
    case 'FAILED':
      return {
        ...base,
        status: 'FAILED',
        failureReason: publicFailureReason(row.lastError),
        nextRetryAt: row.attempts < MAX_ATTEMPTS ? row.nextAttemptAt : null,
      };
    case 'SKIPPED':
      return {
        ...base,
        status: 'NOT_SENT',
        recipientEmail: null,
        lastAttemptAt: null,
        detail:
          row.lastError === ALIAS_SKIP_REASON
            ? 'Already onboarded under this person’s other record'
            : 'Account existed before onboarding emails were introduced',
      };
    case null:
      return {
        ...base,
        status: 'NOT_SENT',
        detail: row.hasLoginAccount ? 'Waiting for the first login' : 'No login account',
      };
  }
}

/** Every row's status in a table, or one row's when `entityId` is given. */
export async function listOnboardingStatuses(
  scope: repository.OnboardingScope,
  entityId: string | null = null,
): Promise<OnboardingStatusItem[]> {
  const rows = await repository.listStatuses(scope, entityId);
  return rows.map(toStatusItem);
}

export type ManualSendOutcome =
  | { result: 'SENT'; recipient: string }
  | { result: 'FAILED'; recipient: string }
  | { result: 'ALREADY_SENT' | 'IN_PROGRESS' | 'NO_EMAIL' | 'INVALID_EMAIL' | 'UNKNOWN_ACCOUNT' };

export interface ManualSendOptions {
  /** For patients: the recipient from the patient's own record (see resolvePatientRecipient). */
  recipient?: PatientRecipient;
}

/**
 * An administrator's send for one person, by tracking key: the single "Send
 * Email" button and every item of a bulk run go through here. Unlike the
 * automatic path it also sends to accounts that predate the feature, but it
 * never sends to anyone already SENT, and the atomic claim means concurrent
 * sends for the same person produce at most one email.
 */
export async function sendOnboardingEmailNow(
  keySource: repository.AccountSource,
  keyId: string,
  actorId?: string,
  options: ManualSendOptions = {},
): Promise<ManualSendOutcome> {
  const account = await repository.findAccountById(keyId);
  if (!account) return { result: 'UNKNOWN_ACCOUNT' };

  const existing = await repository.findRecord(account.source, account.id);
  if (existing?.status === 'SENT') return { result: 'ALREADY_SENT' };
  for (const alias of account.aliases ?? []) {
    const other = await repository.findRecord(alias.source, alias.id);
    if (other?.status === 'SENT') return { result: 'ALREADY_SENT' };
    if (other?.status === 'SENDING') return { result: 'IN_PROGRESS' };
  }

  if (options.recipient?.invalid) return { result: 'INVALID_EMAIL' };
  const recipient = options.recipient ? options.recipient.email : (account.email?.trim() ?? null);
  if (!isDeliverableEmail(recipient)) return { result: 'NO_EMAIL' };

  if (!existing) await repository.insertPending(account.source, account.id, recipient);
  const claim = await repository.claimForManualSend(account.source, account.id, recipient, STALE_LOCK_MINUTES);
  if (!claim) {
    const now = await repository.findRecord(account.source, account.id);
    return { result: now?.status === 'SENT' ? 'ALREADY_SENT' : 'IN_PROGRESS' };
  }

  logger.info(
    { keySource, keyId, accountSource: account.source, accountId: account.id, actorId },
    '[Onboarding] Administrator send of onboarding email',
  );
  const result = await deliver(account, claim, recipient, {
    loginMethod: account.source === 'patients' ? 'otp' : 'password',
  });
  return { result, recipient };
}

export class OnboardingSendError extends Error {
  constructor(
    readonly reason: 'NOT_FOUND' | 'NO_LOGIN' | 'ALREADY_SENT' | 'IN_PROGRESS' | 'NO_EMAIL' | 'INVALID_EMAIL',
    message: string,
  ) {
    super(message);
    this.name = 'OnboardingSendError';
  }
}

/**
 * The per-row "Send Email" action. The person is looked up through the same
 * table join the administrator sees, so a send can only reach someone in a
 * table the caller has permission for. Returns the row's new status (SENT or
 * FAILED); refusals throw OnboardingSendError.
 */
export async function sendOnboardingEmailForEntity(
  scope: repository.OnboardingScope,
  entityId: string,
  actorId?: string,
): Promise<OnboardingStatusItem> {
  const [row] = await repository.listStatuses(scope, entityId);
  if (!row) throw new OnboardingSendError('NOT_FOUND', 'Record not found.');
  if (!row.keySource || !row.keyId) {
    throw new OnboardingSendError('NO_LOGIN', 'This person has no login account to be onboarded to.');
  }
  if (row.status === 'SENT') {
    throw new OnboardingSendError('ALREADY_SENT', 'The onboarding email has already been sent.');
  }

  const options: ManualSendOptions =
    row.patientEmail === undefined
      ? {}
      : { recipient: resolvePatientRecipient(row.patientEmail, row.accountUsername) };
  const outcome = await sendOnboardingEmailNow(row.keySource, row.keyId, actorId, options);
  switch (outcome.result) {
    case 'ALREADY_SENT':
      throw new OnboardingSendError('ALREADY_SENT', 'The onboarding email has already been sent.');
    case 'IN_PROGRESS':
      throw new OnboardingSendError('IN_PROGRESS', 'This onboarding email is already being sent.');
    case 'INVALID_EMAIL':
      throw new OnboardingSendError('INVALID_EMAIL', INVALID_EMAIL_DETAIL);
    case 'NO_EMAIL':
    case 'UNKNOWN_ACCOUNT':
      throw new OnboardingSendError(
        'NO_EMAIL',
        scope === 'patients' ? NO_EMAIL_DETAIL : 'This person has no valid registered email address.',
      );
    case 'SENT':
    case 'FAILED':
      break;
  }

  const [updated] = await repository.listStatuses(scope, entityId);
  return toStatusItem(updated ?? row);
}
