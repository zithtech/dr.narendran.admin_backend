import { randomUUID } from 'node:crypto';

import { query } from '@/db/query.js';
import { logger } from '@/lib/logger.js';
import { invalidateEffectiveAccessCache, onEffectiveAccessChange } from '@/modules/rbac/rbac.service.js';
import { notifyAccountChange, onAccountChange } from '@/modules/users/accountChanges.js';

/**
 * Tells the other processes of this backend when an account or a role changes,
 * so that revoking access takes effect in all of them at once.
 *
 * Each process caches role permissions, and what a connected socket's account
 * is, for 10 seconds. A change made here clears the caches here; over Postgres
 * NOTIFY it now does the same everywhere else.
 *
 * How long a revoked permission can still work:
 *  - normally: until the notice arrives, well under a second;
 *  - at most 10 seconds (EFFECTIVE_ACCESS_TTL_MS, IDENTITY_TTL_MS) while the
 *    listening connection is down, or when something that does not announce its
 *    changes made it (another service, or SQL run by hand).
 *
 * The listening connection is the one of chatRelay.ts, to not hold another one.
 */

export const ACCESS_CHANNEL = 'hms_access_events';

type AccessEvent = { kind: 'account'; id: string } | { kind: 'roles' };

/** Identifies this process in published events, so it ignores its own. */
const INSTANCE_ID = randomUUID();

async function publish(event: AccessEvent): Promise<void> {
  try {
    await query('SELECT pg_notify($1, $2)', [
      ACCESS_CHANNEL,
      JSON.stringify({ ...event, origin: INSTANCE_ID }),
    ]);
  } catch (err) {
    // The other processes still notice when their caches run out.
    logger.warn({ err, kind: event.kind }, '[Access] Could not announce an access change');
  }
}

/** Starts announcing this process's changes. Returns a function that stops it. */
export function startAccessRelay(): () => void {
  const offAccount = onAccountChange((id, source) => {
    if (source === 'local') void publish({ kind: 'account', id });
  });
  const offRoles = onEffectiveAccessChange((source) => {
    if (source === 'local') void publish({ kind: 'roles' });
  });
  return () => {
    offAccount();
    offRoles();
  };
}

/** Applies a change announced by another process. Anything malformed is ignored. */
export function receiveAccessEvent(payload: string | undefined): void {
  let event: { kind?: unknown; id?: unknown; origin?: unknown } | null;
  try {
    event = JSON.parse(payload ?? '') as typeof event;
  } catch {
    return;
  }
  if (!event || typeof event !== 'object' || event.origin === INSTANCE_ID) return;
  if (event.kind === 'roles') invalidateEffectiveAccessCache('remote');
  else if (event.kind === 'account' && typeof event.id === 'string') notifyAccountChange(event.id, 'remote');
}

/** The listening connection is (back) up: changes may have been missed, so check everything again. */
export function resyncAccess(): void {
  invalidateEffectiveAccessCache('remote');
}
