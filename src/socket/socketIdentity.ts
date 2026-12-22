import type { Socket } from 'socket.io';

import { runWithTenantScope, tenantScopeFromToken } from '@/db/tenantContext.js';
import { logger } from '@/lib/logger.js';
import type { AccessTokenPayload } from '@/modules/auth/tokens.js';
import * as usersRepository from '@/modules/users/users.repository.js';
import type { UserAuthContext } from '@/modules/users/users.types.js';

/** How long a connection may act on its account as last read. */
export const IDENTITY_TTL_MS = 10_000;
/** setTimeout fires at once for a longer delay. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** What the server keeps about a connection, on `socket.data`. */
interface SocketIdentityData {
  /** The verified login token the socket connected with. */
  session?: AccessTokenPayload;
  user?: { role: string; rbacRole?: string | undefined };
  identityCheckedAt?: number;
  identityCheck?: Promise<boolean> | undefined;
  /** Number of the latest lookup: an older one that finishes later is ignored. */
  identityCheckNo?: number;
}

const dataOf = (socket: Socket) => socket.data as SocketIdentityData;

/**
 * Reads the account behind a login token, as `requireAuth` does: inside the
 * token's tenant. Null when the account is gone or switched off, or the session
 * was revoked.
 */
export async function findSessionAccount(session: AccessTokenPayload): Promise<UserAuthContext | null> {
  const current = await runWithTenantScope(tenantScopeFromToken(session), () =>
    usersRepository.findAuthContextById(session.sub, session.role),
  );
  return current?.tokenVersion === session.tokenVersion ? current : null;
}

/**
 * Makes sure a connected socket still stands for the account as it is now.
 * HTTP requests re-read the account every time; a socket would otherwise keep
 * the role it connected with for as long as it stays open.
 *
 *  - Account gone, switched off or session revoked: disconnected.
 *  - Another main role (e.g. staff -> doctor): disconnected too, since its rooms
 *    and chat identity were set up for the old one. The client reconnects.
 *  - Another custom role: updated in place.
 *  - The account could not be read: false, but the connection stays.
 *
 * Returns whether the socket may continue. `force` skips the cached result.
 */
export function refreshSocketIdentity(
  socket: Socket,
  { force = false }: { force?: boolean } = {},
): Promise<boolean> {
  const data = dataOf(socket);
  if (!data.session || !data.user) return Promise.resolve(false);
  if (!force) {
    if (data.identityCheck) return data.identityCheck;
    if (Date.now() - (data.identityCheckedAt ?? 0) < IDENTITY_TTL_MS) return Promise.resolve(true);
  }

  const checkNo = (data.identityCheckNo ?? 0) + 1;
  data.identityCheckNo = checkNo;
  // Until this check succeeds, no earlier one counts.
  data.identityCheckedAt = 0;
  const check = checkIdentity(socket, data.session, checkNo).finally(() => {
    if (data.identityCheck === check) data.identityCheck = undefined;
  });
  data.identityCheck = check;
  return check;
}

async function checkIdentity(
  socket: Socket,
  session: AccessTokenPayload,
  checkNo: number,
): Promise<boolean> {
  const data = dataOf(socket);
  let current: UserAuthContext | null;
  try {
    current = await findSessionAccount(session);
  } catch (err) {
    logger.error({ err, socketId: socket.id }, '[Socket] Could not re-check the account');
    return false;
  }
  // A newer check started meanwhile (the account was just changed): its answer counts.
  if (data.identityCheckNo !== checkNo) {
    return data.identityCheck ?? (socket.connected && Boolean(data.identityCheckedAt));
  }

  if (!current || current.role !== data.user?.role) {
    logger.info(
      { socketId: socket.id, reason: current ? 'role changed' : 'session ended' },
      '[Socket] Disconnecting',
    );
    socket.disconnect(true);
    return false;
  }
  data.user.rbacRole = current.rbacRole;
  data.identityCheckedAt = Date.now();
  return true;
}

/** Ends the connection when its login token expires, as HTTP requests would. */
export function disconnectWhenExpired(socket: Socket, expiresAtMs: number): void {
  let timer: NodeJS.Timeout;
  const schedule = () => {
    const left = expiresAtMs - Date.now();
    if (left <= 0) {
      socket.disconnect(true);
      return;
    }
    timer = setTimeout(schedule, Math.min(left, MAX_TIMEOUT_MS));
    timer.unref();
  };
  socket.on('disconnect', () => {
    clearTimeout(timer);
  });
  schedule();
}
