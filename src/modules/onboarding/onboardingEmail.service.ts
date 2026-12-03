import { env } from '@/config/env.js';
import { logger } from '@/lib/logger.js';
import { settingsService } from '@/modules/settings/settings.service.js';
import {
  generateOnboardingEmailHtml,
  generateOnboardingEmailText,
  onboardingEmailSubject,
  type OnboardingLoginMethod,
} from '@/templates/onboardingEmail.js';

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
const DEFAULT_PORTAL_URL = 'http://localhost:5173';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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

/** 5 min, 10 min, 20 min ... capped at 6 h. */
export function retryDelaySeconds(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(BASE_RETRY_SECONDS * 2 ** exponent, MAX_RETRY_SECONDS);
}

/** Prefer the configured portal; otherwise trust the web origin only if CORS already allows it. */
export function resolvePortalUrl(origin?: string | null): string {
  const configured = env.HMS_PORTAL_URL.trim();
  if (configured) return configured.replace(/\/+$/, '');
  const requested = (origin ?? '').trim().replace(/\/+$/, '');
  if (requested && env.CORS_ORIGIN_LIST.includes(requested)) return requested;
  return DEFAULT_PORTAL_URL;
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

  const recipient = account.email?.trim() ?? null;
  if (!isDeliverableEmail(recipient)) {
    /* No row is written, so the email still goes out on a later login once a
       registered address exists. */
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

  const portalUrl = resolvePortalUrl(ctx.origin);
  const { hospitalName, logoUrl } = await loadBranding(account.id, portalUrl);
  const templateOptions = {
    name: account.name ?? account.username,
    role: account.role ?? ctx.role ?? null,
    loginIdentifier: ctx.loginMethod === 'otp' ? null : (ctx.loginIdentifier ?? account.username),
    loginMethod: ctx.loginMethod ?? 'password',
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
