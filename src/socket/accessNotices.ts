import type { Server } from 'socket.io';

import { onEffectiveAccessChange } from '@/modules/rbac/rbac.service.js';
import { onAccountChange } from '@/modules/users/accountChanges.js';

import { getUserRoom } from './socketRooms.js';

/**
 * Sent to open browser sessions when what they may see could have changed, so
 * the admin web reloads its permissions then instead of asking every minute.
 * Permissions are still checked by the API on every request (requirePermission);
 * this only keeps the pages and buttons the web shows in step with them.
 */
export const ACCESS_CHANGED_EVENT = 'rbac:changed';

/** One role save clears the access cache more than once; they go out as one notice. */
const NOTICE_DELAY_MS = 250;

/**
 * Starts the notices. Role, permission and Default Module changes reach every
 * connection of this process; they are announced here whether they were made
 * in this process or in another one (accessRelay.ts), so each connection hears
 * of a change once. A change to one account (its role, or it was switched off)
 * goes to that account's connections only.
 */
export function startAccessNotices(io: Pick<Server, 'emit' | 'to'>): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const offRoles = onEffectiveAccessChange(() => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      io.emit(ACCESS_CHANGED_EVENT, { scope: 'roles' });
    }, NOTICE_DELAY_MS);
    timer.unref?.();
  });
  const offAccount = onAccountChange((accountId) => {
    io.to(getUserRoom(accountId)).emit(ACCESS_CHANGED_EVENT, { scope: 'account' });
  });
  return () => {
    clearTimeout(timer);
    offRoles();
    offAccount();
  };
}
