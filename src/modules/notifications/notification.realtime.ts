import { randomUUID } from 'node:crypto';

import pg from 'pg';
import type { Server, Socket } from 'socket.io';

import { env } from '@/config/env.js';
import { query, queryOne } from '@/db/query.js';
import { logger } from '@/lib/logger.js';
import { getUserRoom } from '@/socket/socketRooms.js';

import { notificationRepository } from './notification.repository.js';
import type { InAppNotificationRecord } from './notification.types.js';

/**
 * Real-time delivery of in-app notifications over the existing Socket.IO
 * server.
 *
 * Both backends (dr.narendran.backend for the mobile apps, admin_backend for
 * the admin web) share one database but each holds its own socket
 * connections. A notification created in one must reach users connected to
 * the other. Whoever changes a notification emits the event to its own
 * sockets straight away and publishes it on Postgres LISTEN/NOTIFY for every
 * other backend process; each event carries the publisher's `origin` so the
 * publisher skips its own copy. Local delivery therefore never depends on the
 * LISTEN connection being up, and each socket gets each event once.
 *
 * Sockets join `user_<id>` rooms on the server after authentication
 * (chatSocket.ts); a client cannot join another user's room. Emitting to
 * several rooms in one call reaches each socket once even if it is in more
 * than one of them.
 *
 * Events (server -> client):
 *   notification:new           InAppNotification
 *   notification:read          { ids: string[] }
 *   notification:read_all      {}
 *   notification:deleted       { ids: string[] }
 *   notification:cleared       {}
 *   notification:unread_count  { count: number }
 *
 * Real-time delivery is best effort: the notification is already stored, and
 * clients refetch on (re)connect, so nothing is lost while a user is offline
 * or while this listener is reconnecting.
 */

export const NOTIFICATION_CHANNEL = 'hms_notification_events';

export type NotificationEvent =
  | { kind: 'created'; id: string; userId: string }
  | { kind: 'read' | 'deleted'; userIds: string[]; ids: string[] }
  | { kind: 'read_all' | 'cleared'; userIds: string[] };

/** Identifies this process in published events, so it ignores its own. */
export const INSTANCE_ID = randomUUID();

let io: Server | null = null;
let client: pg.Client | null = null;
let stopped = false;
let retryMs = 1_000;
let retryTimer: NodeJS.Timeout | null = null;

/** The client-facing shape: the stored record without delivery internals. */
export function toClientNotification(record: InAppNotificationRecord) {
  const {
    idempotencyKey: _key,
    failureReason: _reason,
    deliveryAttempts: _attempts,
    deliveryStatus: _status,
    deliveredAt: _delivered,
    ...rest
  } = record;
  return rest;
}

/** Every id a notification addressed to `userId` may be filed under: the account and its patient/doctor records. */
export async function resolveLinkedIds(userId: string): Promise<string[]> {
  const row = await queryOne<{ ids: string[] | null }>(
    `SELECT array_remove(array_agg(DISTINCT x), NULL) AS ids FROM (
       SELECT $1::text AS x
       UNION ALL SELECT id::text FROM patients WHERE user_account_id::text = $1
       UNION ALL SELECT user_account_id::text FROM patients WHERE id::text = $1
       UNION ALL SELECT id::text FROM doctors WHERE user_account_id::text = $1
       UNION ALL SELECT user_account_id::text FROM doctors WHERE id::text = $1
     ) linked`,
    [userId],
  );
  return row?.ids?.length ? row.ids : [userId];
}

function connectedRooms(ids: string[]): string[] {
  if (!io) return [];
  const rooms = io.sockets.adapter.rooms;
  return [...new Set(ids)].map(getUserRoom).filter(room => rooms.has(room));
}

async function emitUnreadCount(rooms: string[], ids: string[]): Promise<void> {
  if (!io || rooms.length === 0) return;
  const count = await notificationRepository.getUnreadCount(ids);
  io.to(rooms).emit('notification:unread_count', { count });
}

/** Emit one event to this process's sockets. */
export async function deliverLocally(event: NotificationEvent): Promise<void> {
  if (!io) return;
  if (event.kind === 'created') {
    const ids = await resolveLinkedIds(event.userId);
    const rooms = connectedRooms(ids);
    if (rooms.length === 0) return;
    const record = await notificationRepository.getNotificationById(ids, event.id);
    if (!record) return;
    io.to(rooms).emit('notification:new', toClientNotification(record));
    await emitUnreadCount(rooms, ids);
    return;
  }

  const ids = [...new Set((await Promise.all(event.userIds.map(resolveLinkedIds))).flat())];
  const rooms = connectedRooms(ids);
  if (rooms.length === 0) return;
  if (event.kind === 'read' || event.kind === 'deleted') {
    io.to(rooms).emit(`notification:${event.kind}`, { ids: event.ids });
  } else {
    io.to(rooms).emit(`notification:${event.kind}`, {});
  }
  await emitUnreadCount(rooms, ids);
}

/**
 * Announce a change: to this process's sockets directly, and to every other
 * backend process through NOTIFY. Never throws: a failure only costs the live
 * update, the stored notification is unaffected and clients catch up when
 * they next (re)connect.
 */
export async function publishNotificationEvent(event: NotificationEvent): Promise<void> {
  await deliverLocally(event).catch((err: unknown) => {
    logger.warn({ err, kind: event.kind }, '[Notification] Real-time delivery failed');
  });
  try {
    await query('SELECT pg_notify($1, $2)', [NOTIFICATION_CHANNEL, JSON.stringify({ ...event, origin: INSTANCE_ID })]);
  } catch (err) {
    logger.warn({ err, kind: event.kind }, '[Notification] Could not publish event to other backends');
  }
}

/** Parse a NOTIFY payload; null for malformed events and for this process's own. */
export function parseNotificationEvent(payload: string | undefined): NotificationEvent | null {
  if (!payload) return null;
  try {
    const { origin, ...event } = JSON.parse(payload) as Partial<NotificationEvent> & {
      kind?: string;
      origin?: unknown;
    };
    // Already delivered locally by publishNotificationEvent.
    if (origin === INSTANCE_ID) return null;
    if (event.kind === 'created' && typeof event.id === 'string' && typeof event.userId === 'string') {
      return event as NotificationEvent;
    }
    if (
      (event.kind === 'read' || event.kind === 'deleted' || event.kind === 'read_all' || event.kind === 'cleared') &&
      Array.isArray((event as { userIds?: unknown }).userIds)
    ) {
      return event as NotificationEvent;
    }
  } catch {
    // ignore malformed payloads
  }
  return null;
}

function scheduleReconnect(): void {
  if (stopped || retryTimer) return;
  const delay = retryMs;
  retryMs = Math.min(retryMs * 2, 30_000);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void connect();
  }, delay);
  retryTimer.unref();
}

async function connect(): Promise<void> {
  if (stopped) return;
  const listener = new pg.Client({
    connectionString: env.DATABASE_URL_ACTIVE,
    ssl: env.DB_SSL ? { rejectUnauthorized: env.DB_SSL_REJECT_UNAUTHORIZED } : false,
    application_name: 'drnarendran-notification-listener',
    keepAlive: true,
  });
  listener.on('notification', msg => {
    if (msg.channel !== NOTIFICATION_CHANNEL) return;
    const event = parseNotificationEvent(msg.payload);
    if (!event) return;
    deliverLocally(event).catch((err: unknown) => {
      logger.warn({ err, kind: event.kind }, '[Notification] Real-time delivery failed');
    });
  });
  const onLost = (err?: unknown) => {
    if (client === listener) client = null;
    listener.removeAllListeners();
    listener.end().catch(() => undefined);
    if (!stopped) {
      logger.warn({ err }, '[Notification] Real-time listener disconnected; reconnecting');
      scheduleReconnect();
    }
  };
  listener.on('error', onLost);
  listener.on('end', () => onLost());
  try {
    await listener.connect();
    await listener.query('LISTEN hms_notification_events');
    client = listener;
    retryMs = 1_000;
    logger.info('[Notification] Real-time listener started');
  } catch (err) {
    onLost(err);
  }
}

/** Start forwarding notification events to this server's sockets. */
export function startNotificationRealtime(server: Server): void {
  io = server;
  if (env.IS_TEST || client) return;
  stopped = false;
  void connect();
}

export async function stopNotificationRealtime(): Promise<void> {
  stopped = true;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  const current = client;
  client = null;
  if (current) {
    current.removeAllListeners();
    await current.end().catch(() => undefined);
  }
}

/** On connect: send the current unread count so a (re)connecting client is in sync at once. */
export async function sendInitialUnreadCount(socket: Socket, userIds: string[]): Promise<void> {
  try {
    const count = await notificationRepository.getUnreadCount(userIds);
    socket.emit('notification:unread_count', { count });
  } catch (err) {
    logger.warn({ err }, '[Notification] Could not send initial unread count');
  }
}

/** For tests. */
export function setRealtimeServerForTests(server: Server | null): void {
  io = server;
}
