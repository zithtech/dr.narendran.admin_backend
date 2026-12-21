import type { Socket } from 'socket.io';

import { tenantScopeFromToken } from '@/db/tenantContext.js';
import { toClientMessage } from '@/http/toAppError.js';
import { logger } from '@/lib/logger.js';
import { verifyAccessToken } from '@/modules/auth/tokens.js';
import { chatService } from '@/modules/chat/chat.service.js';

import { findSessionAccount } from './socketIdentity.js';

export async function socketAuthMiddleware(
  socket: Socket,
  next: (err?: Error) => void,
): Promise<void> {
  try {
    const authObj = socket.handshake.auth as Record<string, unknown> | undefined;
    const headersObj = socket.handshake.headers as Record<string, unknown> | undefined;

    const rawToken =
      authObj?.['token'] ||
      headersObj?.['authorization'];

    if (!rawToken || typeof rawToken !== 'string') {
      return next(new Error('Authentication required'));
    }

    const token = rawToken.startsWith('Bearer ')
      ? rawToken.slice(7).trim()
      : rawToken.trim();

    if (!token) {
      return next(new Error('Invalid token'));
    }

    const payload = verifyAccessToken(token);

    const current = await findSessionAccount(payload);
    if (!current) {
      return next(new Error('Session is no longer valid'));
    }

    const identity = await chatService.resolveUserIdentity(
      current.id,
      current.role,
    );

    // Explicitly set canonical userId and role on socket.data
    socket.data.userId = current.id;
    socket.data.role = current.role;
    socket.data.tenantScope = tenantScopeFromToken(payload);
    // For checking the account again while connected (refreshSocketIdentity).
    socket.data.session = payload;
    socket.data.identityCheckedAt = Date.now();
    socket.data.user = {
      id: current.id,
      email: current.email,
      role: current.role,
      rbacRole: current.rbacRole,
      patientId: identity.patientId,
      doctorId: identity.doctorId,
      userAccountId: identity.userAccountId || current.id,
      senderType: identity.senderType,
      name: identity.name,
    };

    next();
  } catch (err) {
    logger.warn({ err }, '[Socket] Authentication failed');
    next(new Error(toClientMessage(err, 'Authentication failed')));
  }
}
