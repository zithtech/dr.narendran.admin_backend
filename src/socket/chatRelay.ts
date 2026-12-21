import {randomUUID} from 'node:crypto';
import {gunzipSync, gzipSync} from 'node:zlib';

import pg from 'pg';
import type {Namespace, Server} from 'socket.io';

import {env} from '@/config/env.js';
import {query} from '@/db/query.js';
import {logger} from '@/lib/logger.js';
import {deliverChatEvent, isChatEventName} from '@/modules/chat/chatAccess.js';

import {ACCESS_CHANNEL, receiveAccessEvent, resyncAccess} from './accessRelay.js';

/**
 * Chat events across the two backends.
 *
 * The mobile apps talk to dr.narendran.backend and the admin web talks to
 * dr.narendran.admin_backend. Both store chat in the same database, but each
 * holds only its own socket connections, so a message saved by one never
 * reached a recipient connected to the other (patient <-> admin chat).
 *
 * Every room broadcast of a chat event (`io.to(rooms).emit(...)`) still goes
 * to this process's sockets exactly as before, and is also published on
 * Postgres NOTIFY. Each other backend process re-emits it, unchanged, to the
 * same rooms on its own sockets. Room names, event names and payloads are
 * identical in both backends, so clients need no change. The publisher skips
 * its own events, so each socket gets each event once per emit.
 *
 * Only the events below are relayed. Emits from one socket to others
 * (`socket.to(...)`, e.g. typing) and process-local emits are not.
 *
 * Delivery here is best effort: the message is already saved, and clients
 * load history from the API when a conversation is opened or reconnects.
 */

export const CHAT_RELAY_CHANNEL = 'hms_chat_events';

export const RELAYED_CHAT_EVENTS = new Set([
  'chat:message',
  'chat:message:delivered',
  'chat:delivery',
  'chat:message:read',
  'chat:read',
  'chat:delete',
  'chat:message:delete',
  'chat:message:deleted',
]);

/** NOTIFY payloads are limited to 8000 bytes; larger events are split into parts. */
const PART_SIZE = 7000;
const PART_TIMEOUT_MS = 30_000;
const ROOM_PATTERN =
  /^(?:user_|conversation_|conversation:)[A-Za-z0-9_-]{1,128}$/;
const EVENT_PACKET = 2;

/** Identifies this process in published events, so it ignores its own. */
export const CHAT_RELAY_INSTANCE_ID = randomUUID();

interface RelayedEvent {
  rooms: string[];
  data: unknown[];
}

interface Packet {
  type: number;
  data?: unknown[];
  id?: number;
  nsp?: string;
}
interface BroadcastOpts {
  rooms: Set<string>;
  except?: Set<string>;
  flags?: {local?: boolean};
}
interface AdapterLike {
  nsp: Namespace;
  rooms: Map<string, Set<string>>;
  sids: Map<string, Set<string>>;
  broadcast(packet: Packet, opts: BroadcastOpts): void;
}
type AdapterClass = new (nsp: Namespace) => AdapterLike;

let io: Server | null = null;
let baseBroadcast: AdapterLike['broadcast'] | null = null;
let client: pg.Client | null = null;
let stopped = false;
let retryMs = 1_000;
let retryTimer: NodeJS.Timeout | null = null;
const pending = new Map<
  string,
  {parts: (string | undefined)[]; received: number; at: number}
>();

/** The event to relay for a broadcast, or null when it stays local. */
export function relayableEvent(
  packet: Packet,
  opts: BroadcastOpts,
): RelayedEvent | null {
  if (
    packet.type !== EVENT_PACKET ||
    packet.id !== undefined ||
    !Array.isArray(packet.data)
  )
    return null;
  if (opts.flags?.local || (opts.except && opts.except.size > 0)) return null;
  const event = packet.data[0];
  if (typeof event !== 'string' || !RELAYED_CHAT_EVENTS.has(event)) return null;
  const rooms = [...opts.rooms].filter(room => ROOM_PATTERN.test(room));
  return rooms.length > 0 ? {rooms, data: packet.data} : null;
}

/** The NOTIFY payloads for one event: `origin|eventId|index|count|base64(gzip(json))`. */
export function encodeRelayedEvent(
  event: RelayedEvent,
  origin: string = CHAT_RELAY_INSTANCE_ID,
): string[] {
  const body = gzipSync(JSON.stringify(event)).toString('base64');
  const id = randomUUID();
  const count = Math.max(1, Math.ceil(body.length / PART_SIZE));
  return Array.from(
    {length: count},
    (_, i) =>
      `${origin}|${id}|${i}|${count}|${body.slice(i * PART_SIZE, (i + 1) * PART_SIZE)}`,
  );
}

/**
 * Collect a NOTIFY payload. Returns the event once all its parts have arrived;
 * null for parts still waiting, this process's own events and anything malformed.
 */
export function receiveRelayedPart(
  payload: string | undefined,
  now = Date.now(),
): RelayedEvent | null {
  if (!payload) return null;
  const [origin, id, index, count, chunk] = payload.split('|');
  if (
    !origin ||
    !id ||
    chunk === undefined ||
    origin === CHAT_RELAY_INSTANCE_ID
  )
    return null;
  const i = Number(index);
  const n = Number(count);
  if (
    !Number.isInteger(i) ||
    !Number.isInteger(n) ||
    n < 1 ||
    n > 1000 ||
    i < 0 ||
    i >= n
  )
    return null;

  for (const [key, entry] of pending) {
    if (now - entry.at > PART_TIMEOUT_MS) pending.delete(key);
  }
  const key = `${origin}|${id}`;
  const entry = pending.get(key) ?? {
    parts: new Array<string | undefined>(n).fill(undefined),
    received: 0,
    at: now,
  };
  if (entry.parts.length !== n) return null;
  if (entry.parts[i] === undefined) {
    entry.parts[i] = chunk;
    entry.received += 1;
  }
  if (entry.received < n) {
    pending.set(key, entry);
    return null;
  }
  pending.delete(key);

  try {
    const parsed = JSON.parse(
      gunzipSync(Buffer.from(entry.parts.join(''), 'base64')).toString('utf8'),
    ) as Partial<RelayedEvent>;
    const rooms = Array.isArray(parsed.rooms)
      ? parsed.rooms.filter(
          (r): r is string => typeof r === 'string' && ROOM_PATTERN.test(r),
        )
      : [];
    const data = parsed.data;
    if (
      rooms.length === 0 ||
      !Array.isArray(data) ||
      typeof data[0] !== 'string' ||
      !RELAYED_CHAT_EVENTS.has(data[0])
    ) {
      return null;
    }
    return {rooms, data};
  } catch {
    return null;
  }
}

async function publish(event: RelayedEvent): Promise<void> {
  const parts = encodeRelayedEvent(event);
  // One statement, so all parts of an event are sent together and in order.
  await query(
    'SELECT pg_notify($1, part) FROM unnest($2::text[]) WITH ORDINALITY AS p(part, ord) ORDER BY ord',
    [CHAT_RELAY_CHANNEL, parts],
  );
}

/** This process's sockets a broadcast addresses: in any of `rooms` (all when none), not in `except`. */
function socketsFor(adapter: AdapterLike, opts: BroadcastOpts) {
  const excluded = new Set<string>();
  for (const room of opts.except ?? []) {
    for (const id of adapter.rooms.get(room) ?? []) excluded.add(id);
  }
  const ids = new Set<string>();
  if (opts.rooms.size === 0) {
    for (const id of adapter.sids.keys()) ids.add(id);
  } else {
    for (const room of opts.rooms) {
      for (const id of adapter.rooms.get(room) ?? []) ids.add(id);
    }
  }
  return [...ids]
    .filter(id => !excluded.has(id))
    .flatMap(id => {
      const socket = adapter.nsp.sockets.get(id);
      return socket ? [socket] : [];
    });
}

/**
 * Sends a broadcast to this process's sockets. A chat event goes to each
 * addressed socket separately, and only if that socket's login may read chat
 * now: personal rooms are shared with notifications, and a permission may have
 * been revoked since the socket joined a conversation. Anything else is sent
 * as Socket.IO normally does.
 */
function broadcastLocally(
  adapter: AdapterLike,
  packet: Packet,
  opts: BroadcastOpts,
): void {
  if (
    packet.type === EVENT_PACKET &&
    Array.isArray(packet.data) &&
    isChatEventName(packet.data[0])
  ) {
    for (const socket of socketsFor(adapter, opts)) {
      deliverChatEvent(socket, packet.data);
    }
    return;
  }
  baseBroadcast?.call(adapter, packet, opts);
}

/** Emit a relayed event to this process's sockets, without publishing it again. */
export function deliverRelayedEvent(event: RelayedEvent): void {
  if (!io || !baseBroadcast) return;
  const adapter = io.of('/').adapter as unknown as AdapterLike;
  broadcastLocally(
    adapter,
    {type: EVENT_PACKET, data: event.data, nsp: '/'},
    {rooms: new Set(event.rooms), except: new Set<string>()},
  );
}

/** Handles a Postgres notification: a chat event, or an access change (accessRelay.ts). */
export function handleNotification(msg: {
  channel: string;
  payload?: string | undefined;
}): void {
  if (msg.channel === ACCESS_CHANNEL) {
    receiveAccessEvent(msg.payload);
    return;
  }
  if (msg.channel !== CHAT_RELAY_CHANNEL) return;
  const event = receiveRelayedPart(msg.payload);
  if (event) deliverRelayedEvent(event);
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
  // LISTEN needs its own session (not a pooled/PgBouncer transaction connection).
  const listener = new pg.Client({
    connectionString: env.DATABASE_URL_ACTIVE,
    ssl: env.DB_SSL
      ? {rejectUnauthorized: env.DB_SSL_REJECT_UNAUTHORIZED}
      : false,
    application_name: 'drnarendran-chat-relay',
    keepAlive: true,
  });
  listener.on('notification', handleNotification);
  const onLost = (err?: unknown) => {
    if (client === listener) client = null;
    listener.removeAllListeners();
    listener.end().catch(() => undefined);
    if (!stopped) {
      logger.warn({err}, '[ChatRelay] Listener disconnected; reconnecting');
      scheduleReconnect();
    }
  };
  listener.on('error', onLost);
  listener.on('end', () => onLost());
  try {
    await listener.connect();
    await listener.query(`LISTEN ${CHAT_RELAY_CHANNEL}`);
    await listener.query(`LISTEN ${ACCESS_CHANNEL}`);
    client = listener;
    retryMs = 1_000;
    resyncAccess();
    logger.info('[ChatRelay] Listening for chat events from other backends');
  } catch (err) {
    onLost(err);
  }
}

/**
 * Relay this server's chat broadcasts to the other backend, and theirs to this
 * server's sockets. Call once, right after creating the Socket.IO server.
 */
export function startChatRelay(server: Server): void {
  io = server;
  const Base = server.of('/').adapter.constructor as unknown as AdapterClass;
  const base = Base.prototype.broadcast;
  baseBroadcast = base;

  class ChatRelayAdapter extends Base {
    override broadcast(packet: Packet, opts: BroadcastOpts): void {
      const event = relayableEvent(packet, opts);
      broadcastLocally(this, packet, opts);
      if (event) {
        publish(event).catch((err: unknown) => {
          logger.warn(
            {err, event: event.data[0]},
            '[ChatRelay] Could not publish chat event',
          );
        });
      }
    }
  }
  server.adapter(ChatRelayAdapter as never);

  if (env.IS_TEST || client) return;
  stopped = false;
  void connect();
}

export async function stopChatRelay(): Promise<void> {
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
