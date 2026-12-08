import { logger } from '@/lib/logger.js';

import { purgeExpiredCredentials } from './onboardingCredential.js';
import * as repository from './onboardingEmail.repository.js';
import {
  MAX_ATTEMPTS,
  processOnboardingEmail,
  resolvePatientRecipient,
  sendOnboardingEmailNow,
  STALE_LOCK_MINUTES,
} from './onboardingEmail.service.js';

/* ── Background worker ────────────────────────────────────────────────────

   The doctor and patient apps sign in through the main backend, which only
   records a PENDING row on first login (it has no email service). This worker
   turns those rows into emails, and also runs the automatic retries of failed
   sends and recovers sends abandoned by a crashed process. Every send goes
   through the same atomic claim as the login path, so running it on several
   instances (or alongside a login) never sends twice. */

const WORKER_BATCH = 20;
const ALIAS_REASON = 'Already onboarded under another record for the same person';

export async function runOnboardingWorkerOnce(): Promise<number> {
  await purgeExpiredCredentials();
  const due = await repository.listDueForWorker(WORKER_BATCH, MAX_ATTEMPTS, STALE_LOCK_MINUTES);
  for (const queued of due) {
    try {
      const account = await repository.findAccountById(queued.accountId);
      const queuedRecord = await repository.findRecord(queued.accountSource, queued.accountId);
      if (!account) {
        if (queuedRecord) await repository.markSkipped(queuedRecord.id, 'Account no longer exists');
        continue;
      }
      /* Queued under a patient record that now has a login account: the
         person is tracked under the account, so retire the old key. */
      if (queuedRecord && (account.source !== queued.accountSource || account.id !== queued.accountId)) {
        await repository.markSkipped(queuedRecord.id, ALIAS_REASON);
      }
      await processOnboardingEmail({
        userId: account.id,
        loginMethod: account.source === 'patients' ? 'otp' : 'password',
      });
    } catch (err) {
      logger.error(
        { accountSource: queued.accountSource, accountId: queued.accountId, err },
        '[Onboarding] Worker failed to process a queued onboarding email',
      );
    }
  }
  return due.length;
}

let workerTimer: NodeJS.Timeout | null = null;
let workerRunning = false;

export const onboardingEmailWorker = {
  start(intervalMs = 30_000): void {
    if (process.env['NODE_ENV'] === 'test' || workerTimer) return;
    const tick = () => {
      if (workerRunning) return;
      workerRunning = true;
      runOnboardingWorkerOnce()
        .catch((err: unknown) => {
          const code = (err as { code?: string } | null)?.code;
          logger.error(
            { err },
            code === '42P01'
              ? '[Onboarding] user_onboarding_emails table is missing; run the migrations'
              : '[Onboarding] Worker run failed',
          );
        })
        .finally(() => {
          workerRunning = false;
        });
    };
    logger.info('[Onboarding] Onboarding email worker started');
    tick();
    workerTimer = setInterval(tick, intervalMs);
    workerTimer.unref();
  },
  stop(): void {
    if (workerTimer) clearInterval(workerTimer);
    workerTimer = null;
  },
};

/* ── Bulk send ("Send All Pending Emails") ───────────────────────────────

   One bulk run at a time per process. It runs in the background in small
   batches with a pause between them, so it neither blocks requests nor
   floods the SMTP provider, and one failed send does not stop the rest.
   Each person goes through sendOnboardingEmailNow's atomic claim, so a person
   already SENT is never emailed again and a concurrent single send, login or
   second instance cannot double up. */

export const BULK_BATCH_SIZE = 10;
export const BULK_BATCH_PAUSE_MS = 1_000;

export type BulkCategory = repository.BulkCategory;

interface CategoryCounts {
  total: number;
  sent: number;
  failed: number;
  skipped: number;
}

export interface BulkSendSummary {
  state: 'idle' | 'running' | 'completed';
  startedAt: string | null;
  finishedAt: string | null;
  categories: BulkCategory[];
  /** Eligible people found when the run started. */
  total: number;
  sent: number;
  failed: number;
  /** Not sent: no valid email, already sent meanwhile, or another send in progress. */
  skipped: number;
  skippedNoEmail: number;
  remaining: number;
  byCategory: Record<BulkCategory, CategoryCounts>;
}

const emptyCounts = (): Record<BulkCategory, CategoryCounts> => ({
  patients: { total: 0, sent: 0, failed: 0, skipped: 0 },
  doctors: { total: 0, sent: 0, failed: 0, skipped: 0 },
  user_accounts: { total: 0, sent: 0, failed: 0, skipped: 0 },
});

const IDLE: BulkSendSummary = {
  state: 'idle',
  startedAt: null,
  finishedAt: null,
  categories: [],
  total: 0,
  sent: 0,
  failed: 0,
  skipped: 0,
  skippedNoEmail: 0,
  remaining: 0,
  byCategory: emptyCounts(),
};

let current: BulkSendSummary = IDLE;

export class BulkSendInProgressError extends Error {
  constructor(readonly summary: BulkSendSummary) {
    super('A bulk onboarding email run is already in progress.');
    this.name = 'BulkSendInProgressError';
  }
}

const snapshot = (): BulkSendSummary => structuredClone(current);

export function getBulkSendStatus(): BulkSendSummary {
  return snapshot();
}

async function candidatesFor(categories: BulkCategory[]): Promise<repository.BulkCandidate[]> {
  const all = await repository.listBulkCandidates(STALE_LOCK_MINUTES);
  return all.filter(c => categories.includes(c.category));
}

/** How many people a bulk run would try, per category (before email checks). */
export async function previewBulkSend(categories: BulkCategory[]) {
  const candidates = await candidatesFor(categories);
  const byCategory = { patients: 0, doctors: 0, user_accounts: 0 };
  for (const c of candidates) byCategory[c.category] += 1;
  return { eligible: candidates.length, byCategory, running: current.state === 'running' };
}

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function runBulk(candidates: repository.BulkCandidate[], actorId?: string): Promise<void> {
  for (let i = 0; i < candidates.length; i += BULK_BATCH_SIZE) {
    if (i > 0) await pause(BULK_BATCH_PAUSE_MS);
    for (const candidate of candidates.slice(i, i + BULK_BATCH_SIZE)) {
      const counts = current.byCategory[candidate.category];
      try {
        const outcome = await sendOnboardingEmailNow(
          candidate.keySource,
          candidate.keyId,
          actorId,
          candidate.category === 'patients' && candidate.patientEmail !== undefined
            ? { recipient: resolvePatientRecipient(candidate.patientEmail, candidate.accountUsername) }
            : {},
        );
        if (outcome.result === 'SENT') {
          current.sent += 1;
          counts.sent += 1;
        } else if (outcome.result === 'FAILED') {
          current.failed += 1;
          counts.failed += 1;
        } else {
          current.skipped += 1;
          counts.skipped += 1;
          if (
            outcome.result === 'NO_EMAIL' ||
            outcome.result === 'INVALID_EMAIL' ||
            outcome.result === 'UNKNOWN_ACCOUNT'
          ) {
            current.skippedNoEmail += 1;
          }
        }
      } catch (err) {
        current.failed += 1;
        counts.failed += 1;
        logger.error(
          { keySource: candidate.keySource, keyId: candidate.keyId, err },
          '[Onboarding] Bulk send failed for one person',
        );
      }
      current.remaining -= 1;
    }
  }
}

/**
 * Start a bulk run for the given categories and return immediately with the
 * initial summary. Throws BulkSendInProgressError if a run is already going.
 */
export async function startBulkSend(categories: BulkCategory[], actorId?: string): Promise<BulkSendSummary> {
  if (current.state === 'running') throw new BulkSendInProgressError(snapshot());

  // Claim the run before any await, so two requests cannot both start one.
  current = { ...IDLE, state: 'running', startedAt: new Date().toISOString(), categories, byCategory: emptyCounts() };

  let candidates: repository.BulkCandidate[];
  try {
    candidates = await candidatesFor(categories);
  } catch (err) {
    current = IDLE;
    throw err;
  }
  current.total = candidates.length;
  current.remaining = candidates.length;
  for (const c of candidates) current.byCategory[c.category].total += 1;

  logger.info(
    { actorId, categories, total: candidates.length },
    '[Onboarding] Bulk onboarding email run started',
  );

  const started = snapshot();
  void runBulk(candidates, actorId)
    .catch((err: unknown) => {
      logger.error({ err }, '[Onboarding] Bulk onboarding email run stopped unexpectedly');
    })
    .finally(() => {
      current.state = 'completed';
      current.finishedAt = new Date().toISOString();
      logger.info(
        { sent: current.sent, failed: current.failed, skipped: current.skipped, remaining: current.remaining },
        '[Onboarding] Bulk onboarding email run finished',
      );
    });
  return started;
}

/** For tests: forget the last run. */
export function resetBulkSendForTests(): void {
  current = IDLE;
}
