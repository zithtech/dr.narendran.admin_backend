import type { RequestHandler } from 'express';
import type { Socket } from 'socket.io';

import { runWithTenantScope, type TenantScope } from '@/db/tenantContext.js';
import { requirePermissionOrPatient } from '@/http/middleware/rbac.middleware.js';
import { logger } from '@/lib/logger.js';
import { rbacService, resolvePortalType } from '@/modules/rbac/rbac.service.js';

type ChatAction = 'read' | 'create' | 'delete';

interface ChatLogin {
  role: string;
  rbacRole?: string | undefined;
}

/** Staff may also read and send with a support permission; deleting always needs CHAT itself. */
const STAFF_FALLBACK_SLUGS = ['SUPPORT', 'PATIENT_SUPPORT', 'DOCTOR_SUPPORT'];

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
 * Chat permission for the HTTP routes; use after requireAuth. Patients need the
 * CHAT permission itself, as the patient portal menu does: a support permission
 * does not open chat for them.
 */
export function requireChatPermission(action: ChatAction): RequestHandler {
  return (req, res, next) => {
    const fallbackSlugs = req.user ? fallbackSlugsFor(req.user, action) : [];
    // requirePermission refuses every patient login; chat is open to patients who hold CHAT.
    requirePermissionOrPatient('CHAT', action, fallbackSlugs)(req, res, next);
  };
}

/** Whether this socket's login may use chat: the same rules as the HTTP routes. */
export async function socketMayChat(socket: Socket, action: ChatAction): Promise<boolean> {
  const user = socket.data.user as ChatLogin | undefined;
  if (!user) return false;
  const scope = (socket.data.tenantScope as TenantScope | undefined) ?? {
    tenantId: null,
    isMasterAdmin: false,
  };
  try {
    return await runWithTenantScope(scope, () =>
      rbacService.hasPermission(
        user.rbacRole ?? user.role,
        'CHAT',
        action,
        fallbackSlugsFor(user, action),
      ),
    );
  } catch (err) {
    logger.error({ err }, '[Chat] Permission check failed');
    return false;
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

/**
 * Checks every chat event a socket sends, so switching the permission
 * off also stops connections that are already open. Events are checked one
 * after another to keep their order (a leave must not overtake its join).
 */
export function guardChatSocket(socket: Socket): void {
  let queue: Promise<void> = Promise.resolve();
  socket.use((packet, next) => {
    const event = String(packet[0]);
    if (!event.startsWith('chat:') && !event.startsWith('CHAT_')) {
      next();
      return;
    }
    queue = queue.then(async () => {
      const action = actionFor(event);
      if (action === null || (await socketMayChat(socket, action))) {
        next();
        return;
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
