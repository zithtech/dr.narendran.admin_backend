import type { Server as HttpServer } from 'node:http';

import { Server } from 'socket.io';

import { env } from '@/config/env.js';
import { logger } from '@/lib/logger.js';
import { sweepChatSockets } from '@/modules/chat/chatAccess.js';
import {
  sendInitialUnreadCount,
  startNotificationRealtime,
} from '@/modules/notifications/notification.realtime.js';
import { notificationService } from '@/modules/notifications/notification.service.js';
import { onEffectiveAccessChange } from '@/modules/rbac/rbac.service.js';
import { onAccountChange } from '@/modules/users/accountChanges.js';

import { startAccessNotices } from './accessNotices.js';
import { startAccessRelay } from './accessRelay.js';
import { startChatRelay } from './chatRelay.js';
import { registerChatSocketHandlers } from './chatSocket.js';
import { presenceManager } from './presenceManager.js';
import { socketAuthMiddleware } from './socketAuth.js';
import { disconnectWhenExpired } from './socketIdentity.js';

let ioInstance: Server | null = null;

export function initSocket(httpServer: HttpServer): Server {
  if (ioInstance) return ioInstance;

  // Same rule as the HTTP CORS policy in http/app.ts: allowlist or nothing.
  // Never '*' — combined with credentials it would let any site use a user's session.
  const allowedOrigins: string[] | false =
    env.CORS_ORIGIN_LIST.length > 0 ? env.CORS_ORIGIN_LIST : false;

  const io = new Server(httpServer, {
    cors: {
      origin: allowedOrigins,
      credentials: true,
      methods: ['GET', 'POST'],
    },
    pingTimeout: 30000,
    pingInterval: 25000,
    transports: ['websocket', 'polling'],
  });

  // Chat events also reach users connected to the other backend (patient app <-> admin web).
  startChatRelay(io);

  presenceManager.setIO(io);

  // Periodically prune stale presence records whose heartbeats have expired
  const pruneInterval = setInterval(() => {
    presenceManager.pruneStale();
  }, 30_000);
  pruneInterval.unref();

  // Authenticate socket connections via JWT
  io.use((socket, next) => {
    void socketAuthMiddleware(socket, next);
  });

  io.on('connection', socket => {
    registerChatSocketHandlers(io, socket);

    const session = socket.data.session as { expiresAt?: number } | undefined;
    if (session?.expiresAt) disconnectWhenExpired(socket, session.expiresAt * 1000);

    // Bring the bell up to date on every (re)connect.
    const user = socket.data.user as { id?: string; role?: string } | undefined;
    if (user?.id && user.role) {
      void notificationService
        .resolveUserIdsForContext({ id: user.id, role: user.role })
        .then(ids => sendInitialUnreadCount(socket, ids))
        .catch(() => undefined);
    }
  });

  // Live notification events (from this backend and the other one) to connected sockets.
  startNotificationRealtime(io);

  // Role and account changes made here are announced to the other processes, and
  // theirs arrive here (accessRelay.ts). Either way open connections are checked at once.
  startAccessRelay();
  // And open admin web sessions reload what they may see (accessNotices.ts).
  startAccessNotices(io);
  onEffectiveAccessChange(() => {
    sweepChatSockets(io.of('/')).catch((err: unknown) => {
      logger.warn({ err }, '[Chat] Could not re-check connections after a role change');
    });
  });

  // The same when an account is given another role, switched off or deleted.
  onAccountChange(accountId => {
    sweepChatSockets(io.of('/'), accountId).catch((err: unknown) => {
      logger.warn({ err }, '[Chat] Could not re-check connections after an account change');
    });
  });

  ioInstance = io;
  return io;
}

export function getIO(): Server {
  if (!ioInstance) {
    throw new Error('Socket.IO is not initialized yet');
  }
  return ioInstance;
}
