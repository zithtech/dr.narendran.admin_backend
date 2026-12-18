import type { Request, RequestHandler } from 'express';
import type { Namespace, Socket } from 'socket.io';

import { getTenantScope, runWithTenantScope, type TenantScope } from '@/db/tenantContext.js';
import { requirePermissionOrPatient } from '@/http/middleware/rbac.middleware.js';
import { logger } from '@/lib/logger.js';
import { rbacService, resolvePortalType } from '@/modules/rbac/rbac.service.js';
import { presenceManager } from '@/socket/presenceManager.js';

type ChatAction = 'read' | 'create' | 'delete';

interface ChatLogin {
  role: string;
  rbacRole?: string | undefined;
}

/** Staff may also read and send with a support permission; deleting always needs CHAT itself. */
const STAFF_FALLBACK_SLUGS = ['SUPPORT', 'PATIENT_SUPPORT', 'DOCTOR_SUPPORT'];

const NO_TENANT: TenantScope = { tenantId: null, isMasterAdmin: false };

function roleNameOf(user: ChatLogin): string {
  return user.rbacRole || user.role;
}

function isPatientLogin(user: ChatLogin): boolean {
  return (
    user.role.trim().toLowerCase() === 'patient' ||
    resolvePortalType(user.rbacRole ?? user.role) === 'PATIENT'
  );
}

/** Modules that can stand in for CHAT for this login and action. */
function fallbackSlugsFor(user: ChatLogin, action: ChatAction): string[] {
  return action === 'delete' || isPatientLogin(user) ? [] : STAFF_FALLBACK_SLUGS;
}

/**
 * CHAT denied on purpose (cleared in the role's matrix, or off in its Default
 * Package) stays closed: a support permission must not open what an admin
 * switched off. See rbacService.hasPermission.
 */
const CHAT_CHECK = { respectDenial: true } as const;

function scopeOf(req: Request): TenantScope {
  return req.tenantScope ?? getTenantScope() ?? NO_TENANT;
}

/**
 * Chat permission for the HTTP routes; use after requireAuth. Patients need the
 * CHAT permission itself, as the patient portal menu does: a support permission
 * does not open chat for them.
 */
export function requireChatPermission(action: ChatAction): RequestHandler {
  return (req, res, next) => {
    const fallbackSlugs = req.user ? fallbackSlugsFor(req.user, action) : [];
    // requirePermission refuses every patient login; chat is open to patients who hold CHAT.
    requirePermissionOrPatient('CHAT', action, fallbackSlugs, CHAT_CHECK)(req, res, next);
  };
}

/**
 * Whether this login may browse the whole patient list from chat. Reading chat
 * through a support permission is not enough: the role needs CHAT itself (no
 * stand-in modules) or the Patients module. Patients and doctors never may.
 */
export async function mayListPatientDirectory(user: ChatLogin): Promise<boolean> {
  if (isPatientLogin(user)) return false;
  const role = roleNameOf(user);
  if (await rbacService.hasPermission(role, 'CHAT', 'read')) return true;
  return rbacService.hasPermission(role, 'PATIENTS', 'read');
}

/** The patient directory guard for HTTP routes; use after requireChatPermission. */
export const requirePatientDirectory: RequestHandler = (req, res, next) => {
  void (async () => {
    try {
      const user = req.user;
      const allowed = user
        ? await runWithTenantScope(scopeOf(req), () => mayListPatientDirectory(user))
        : false;
      if (!allowed) {
        res.status(403).json({
          success: false,
          error: 'You do not have permission to browse the patient list.',
        });
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  })();
};

/** Whether this socket's login may use chat: the same rules as the HTTP routes, checked now. */
export async function socketMayChat(socket: Socket, action: ChatAction): Promise<boolean> {
  const user = socket.data.user as ChatLogin | undefined;
  if (!user) return false;
  const scope = (socket.data.tenantScope as TenantScope | undefined) ?? NO_TENANT;
  try {
    return await runWithTenantScope(scope, () =>
      rbacService.hasPermission(
        roleNameOf(user),
        'CHAT',
        action,
        fallbackSlugsFor(user, action),
        CHAT_CHECK,
      ),
    );
  } catch (err) {
    logger.error({ err }, '[Chat] Permission check failed');
    return false;
  }
}

const CONVERSATION_ROOM = /^conversation[_:]/;

/**
 * Takes a socket out of every conversation it joined, so it stops receiving
 * those conversations' events. Its personal room stays: notifications use it,
 * and chat events sent there are checked per socket (deliverChatEvent).
 */
export function revokeChatSubscriptions(socket: Socket): void {
  let left = 0;
  for (const room of socket.rooms) {
    if (CONVERSATION_ROOM.test(room)) {
      void socket.leave(room);
      left += 1;
    }
  }
  presenceManager.clearSocketConversations(socket.id);
  if (left > 0) {
    logger.info({ socketId: socket.id, rooms: left }, '[Chat] Left conversations: CHAT permission revoked');
  }
}

/** The permission each chat event needs; null = always allowed (it only cleans up). */
function actionFor(event: string): ChatAction | null {
  switch (event) {
    case 'chat:send':
      return 'create';
    case 'chat:delete':
    case 'chat:message:delete':
      return 'delete';
    case 'chat:leave':
    case 'CHAT_CLOSED':
      return null;
    default:
      return 'read';
  }
}

/** Chat events, both directions: `chat:*` and `CHAT_*`. */
export function isChatEventName(event: unknown): event is string {
  return typeof event === 'string' && (event.startsWith('chat:') || event.startsWith('CHAT_'));
}

/**
 * Checks every chat event a socket sends, so switching the permission
 * off also stops connections that are already open. Events are checked one
 * after another to keep their order (a leave must not overtake its join).
 */
export function guardChatSocket(socket: Socket): void {
  let queue: Promise<void> = Promise.resolve();
  socket.use((packet, next) => {
    const event = String(packet[0]);
    if (!isChatEventName(event)) {
      next();
      return;
    }
    queue = queue.then(async () => {
      const action = actionFor(event);
      if (action === null || (await socketMayChat(socket, action))) {
        next();
        return;
      }
      if (action === 'read' || !(await socketMayChat(socket, 'read'))) {
        revokeChatSubscriptions(socket);
      }
      const message = `You do not have ${action} permission for CHAT.`;
      const callback: unknown = packet[packet.length - 1];
      if (typeof callback === 'function') {
        (callback as (res: { success: false; error: string }) => void)({ success: false, error: message });
      }
      socket.emit('chat:error', { code: 'FORBIDDEN', message });
    });
  });
}

/**
 * Sends a chat event to one socket only if its login may read chat right now.
 * Otherwise the event is dropped and the socket leaves its conversations.
 * Events to one socket keep their order (a message before its read receipt).
 */
export function deliverChatEvent(socket: Socket, data: readonly unknown[]): void {
  const outbox = (socket.data.chatOutbox as Promise<void> | undefined) ?? Promise.resolve();
  socket.data.chatOutbox = outbox.then(async () => {
    if (!socket.connected) return;
    if (await socketMayChat(socket, 'read')) {
      (socket.emit as (...args: unknown[]) => boolean)(...data);
    } else {
      revokeChatSubscriptions(socket);
    }
  });
}

/**
 * Re-checks every connected socket, e.g. after a role's permissions changed:
 * sockets that may no longer read chat leave their conversations at once.
 */
export async function sweepChatSockets(nsp: Namespace): Promise<void> {
  await Promise.all(
    [...nsp.sockets.values()].map(async (socket) => {
      if (!(await socketMayChat(socket, 'read'))) revokeChatSubscriptions(socket);
    }),
  );
}
