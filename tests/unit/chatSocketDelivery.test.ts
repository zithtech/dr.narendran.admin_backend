import { Server } from 'socket.io';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/* Each role gets the permission rows in state.roles; the real RBAC service reads them. */
const state = vi.hoisted((): { roles: Record<string, Record<string, unknown>[]> } => ({ roles: {} }));

vi.mock('@/db/pool.js', () => ({
  pool: {
    connect: vi.fn(),
    query: vi.fn((sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM rbac_roles WHERE')) {
        return Promise.resolve({ rows: [{ name: params[0], is_system_role: false }] });
      }
      if (sql.includes('FROM rbac_role_permissions')) {
        return Promise.resolve({ rows: state.roles[String(params[0])] ?? [] });
      }
      return Promise.resolve({ rows: [] });
    }),
  },
}));

import { sweepChatSockets } from '@/modules/chat/chatAccess.js';
import { invalidateEffectiveAccessCache } from '@/modules/rbac/rbac.service.js';
import { deliverRelayedEvent, startChatRelay } from '@/socket/chatRelay.js';

const READER = { module_slug: 'CHAT', can_read: true, can_create: true };

/*
 * The real Socket.IO server and adapter (with the chat relay installed, as in
 * production), with stand-in sockets: `emit` is what a chat event reaches,
 * `client.writeToEngine` what an ordinary broadcast (a notification) reaches.
 */
const io = new Server();
startChatRelay(io);
const nsp = io.of('/');

interface TestSocket {
  id: string;
  rooms: Set<string>;
  chat: unknown[][];
  notifications: ReturnType<typeof vi.fn>;
}

function connect(id: string, rbacRole: string, rooms: string[]): TestSocket {
  const chat: unknown[][] = [];
  const notifications = vi.fn();
  const socketRooms = new Set([id, ...rooms]);
  const socket = {
    id,
    connected: true,
    data: { user: { id, role: 'staff', rbacRole } },
    rooms: socketRooms,
    emit: (...args: unknown[]) => chat.push(args),
    leave: (room: string) => {
      socketRooms.delete(room);
      nsp.adapter.del(id, room);
    },
    client: { writeToEngine: notifications },
  };
  nsp.sockets.set(id, socket as never);
  nsp.adapter.addAll(id, socketRooms);
  return { id, rooms: socketRooms, chat, notifications };
}

const roles = (next: Record<string, Record<string, unknown>[]>) => {
  state.roles = next;
  invalidateEffectiveAccessCache();
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const events = (socket: TestSocket) => socket.chat.map(([event]) => event);

beforeEach(() => {
  for (const id of [...nsp.sockets.keys()]) {
    nsp.adapter.delAll(id);
    nsp.sockets.delete(id);
  }
  roles({ Reader: [READER], Clerk: [] });
});

describe('chat delivery to sockets', () => {
  it('reaches an authorized user and not one without Chat, in their personal rooms', async () => {
    const reader = connect('s-reader', 'Reader', ['user_reader']);
    const clerk = connect('s-clerk', 'Clerk', ['user_clerk']);

    io.to(['user_reader', 'user_clerk']).emit('chat:message', { message: 'secret' });
    await settle();

    expect(reader.chat).toEqual([['chat:message', { message: 'secret' }]]);
    expect(clerk.chat).toEqual([]);
  });

  it('still sends notifications to users without Chat', async () => {
    const reader = connect('s-reader', 'Reader', ['user_reader']);
    const clerk = connect('s-clerk', 'Clerk', ['user_clerk']);

    io.to(['user_reader', 'user_clerk']).emit('notification:new', { id: 'n1' });
    await settle();

    expect(clerk.notifications).toHaveBeenCalledOnce();
    expect(reader.notifications).toHaveBeenCalledOnce();
    expect(clerk.rooms.has('user_clerk')).toBe(true);
  });

  it('drops a user whose Chat was revoked from the conversation at the next event', async () => {
    const reader = connect('s-reader', 'Reader', ['user_reader', 'conversation_c1', 'conversation:c1']);
    const other = connect('s-other', 'Reader', ['user_other', 'conversation_c1', 'conversation:c1']);

    io.to('conversation_c1').emit('chat:message', { message: 'before' });
    await settle();
    expect(events(reader)).toEqual(['chat:message']);

    roles({ Reader: [{ module_slug: 'CHAT' }] });
    io.to('conversation_c1').emit('chat:message', { message: 'after' });
    await settle();

    expect(reader.chat).toHaveLength(1);
    expect(other.chat).toHaveLength(1);
    expect([...reader.rooms]).toEqual(['s-reader', 'user_reader']);
    expect(nsp.adapter.rooms.get('conversation_c1')).toBeUndefined();
  });

  it('removes revoked users from their conversations as soon as roles change', async () => {
    const reader = connect('s-reader', 'Reader', ['user_reader', 'conversation_c1']);
    const keeper = connect('s-keeper', 'Keeper', ['user_keeper', 'conversation_c1']);
    roles({ Reader: [], Keeper: [READER] });

    await sweepChatSockets(nsp);

    expect(reader.rooms.has('conversation_c1')).toBe(false);
    expect(keeper.rooms.has('conversation_c1')).toBe(true);
  });

  it('filters events relayed from the other backend the same way', async () => {
    const reader = connect('s-reader', 'Reader', ['user_reader']);
    const clerk = connect('s-clerk', 'Clerk', ['user_clerk']);

    deliverRelayedEvent({ rooms: ['user_reader', 'user_clerk'], data: ['chat:message', { message: 'relayed' }] });
    await settle();

    expect(reader.chat).toEqual([['chat:message', { message: 'relayed' }]]);
    expect(clerk.chat).toEqual([]);
  });

  it('keeps presence to users with Chat, and keeps the order of events', async () => {
    const reader = connect('s-reader', 'Reader', ['user_reader']);
    const clerk = connect('s-clerk', 'Clerk', ['user_clerk']);

    io.emit('chat:user:online', { userId: 'u9' });
    io.to('user_reader').emit('chat:message', { id: 'm1' });
    io.to('user_reader').emit('chat:message:read', { messageIds: ['m1'] });
    await settle();

    expect(events(reader)).toEqual(['chat:user:online', 'chat:message', 'chat:message:read']);
    expect(clerk.chat).toEqual([]);
  });

  it('does not send a socket its own typing events', async () => {
    const reader = connect('s-reader', 'Reader', ['conversation_c1']);
    const other = connect('s-other', 'Reader', ['conversation_c1']);

    io.to('conversation_c1').except('s-reader').emit('chat:typing', { typing: true });
    await settle();

    expect(reader.chat).toEqual([]);
    expect(events(other)).toEqual(['chat:typing']);
  });
});
