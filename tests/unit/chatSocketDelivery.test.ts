import { Server } from 'socket.io';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/* Each role gets the permission rows in state.roles; the real RBAC service reads them. */
const state = vi.hoisted((): {
  roles: Record<string, Record<string, unknown>[]>;
  /** The stored accounts, by id. */
  accounts: Record<string, { role: string; rbacRole?: string; tokenVersion: number }>;
} => ({ roles: {}, accounts: {} }));

vi.mock('@/modules/users/users.repository.js', () => ({
  findAuthContextById: vi.fn((id: string) => {
    const account = state.accounts[id];
    return Promise.resolve(account ? { id, email: '', ...account } : null);
  }),
}));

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
import * as usersRepository from '@/modules/users/users.repository.js';
import { deliverRelayedEvent, startChatRelay } from '@/socket/chatRelay.js';
import { disconnectWhenExpired, IDENTITY_TTL_MS, refreshSocketIdentity } from '@/socket/socketIdentity.js';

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
  connected: () => boolean;
  /** Pretends the account was last read `ms` ago. */
  age: (ms: number) => void;
  raw: never;
}

function connect(id: string, rbacRole: string, rooms: string[]): TestSocket {
  const chat: unknown[][] = [];
  const notifications = vi.fn();
  const socketRooms = new Set([id, ...rooms]);
  state.accounts[id] = { role: 'staff', rbacRole, tokenVersion: 0 };
  const socket = {
    id,
    connected: true,
    data: {
      userId: id,
      user: { id, role: 'staff', rbacRole },
      session: { sub: id, email: '', role: 'staff', tokenVersion: 0 },
      identityCheckedAt: Date.now(),
    },
    disconnect: () => {
      socket.connected = false;
    },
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
  return {
    id,
    rooms: socketRooms,
    chat,
    notifications,
    connected: () => socket.connected,
    age: (ms) => {
      socket.data.identityCheckedAt = Date.now() - ms;
    },
    raw: socket as never,
  };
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
  state.accounts = {};
  vi.mocked(usersRepository.findAuthContextById).mockClear();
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

describe('a connected socket follows its account', () => {
  const rooms = ['user_x', 'conversation_c1'];
  const say = async (message: string) => {
    io.to('conversation_c1').emit('chat:message', { message });
    await settle();
  };

  it('stops getting chat as soon as the account is given a role without Chat', async () => {
    const reader = connect('s-reader', 'Reader', rooms);
    const other = connect('s-other', 'Reader', rooms);
    await say('before');
    expect(reader.chat).toHaveLength(1);

    state.accounts['s-reader'] = { role: 'staff', rbacRole: 'Clerk', tokenVersion: 0 };
    await sweepChatSockets(nsp, 's-reader');
    await say('after');

    expect(reader.chat).toHaveLength(1);
    expect(reader.rooms.has('conversation_c1')).toBe(false);
    expect(reader.connected()).toBe(true);
    expect(other.chat).toHaveLength(2);
    // Only the changed account was read again.
    expect(vi.mocked(usersRepository.findAuthContextById).mock.calls.map(([id]) => id)).toEqual(['s-reader']);
  });

  it('notices a role changed by another process at the first event after the account goes stale', async () => {
    const reader = connect('s-reader', 'Reader', rooms);
    state.accounts['s-reader'] = { role: 'staff', rbacRole: 'Clerk', tokenVersion: 0 };
    reader.age(IDENTITY_TTL_MS);
    await say('after');
    expect(reader.chat).toEqual([]);
  });

  it('gains chat when the new role has it', async () => {
    const clerk = connect('s-clerk', 'Clerk', rooms);
    state.accounts['s-clerk'] = { role: 'staff', rbacRole: 'Reader', tokenVersion: 0 };
    await sweepChatSockets(nsp, 's-clerk');
    await say('welcome');
    expect(clerk.chat).toHaveLength(1);
  });

  it.each([
    ['deleted or switched off', undefined],
    ['revoked', { role: 'staff', rbacRole: 'Reader', tokenVersion: 1 }],
    ['given another main role', { role: 'doctor', rbacRole: 'doctor', tokenVersion: 0 }],
  ])('is disconnected when the account is %s', async (_what, account) => {
    const reader = connect('s-reader', 'Reader', rooms);
    if (account) state.accounts['s-reader'] = account;
    else delete state.accounts['s-reader'];
    await sweepChatSockets(nsp, 's-reader');
    await say('after');
    expect(reader.connected()).toBe(false);
    expect(reader.chat).toEqual([]);
  });

  it('gets nothing while the account cannot be read, but stays connected', async () => {
    const reader = connect('s-reader', 'Reader', rooms);
    vi.mocked(usersRepository.findAuthContextById).mockRejectedValueOnce(new Error('db down'));
    reader.age(IDENTITY_TTL_MS);
    await say('lost');
    expect(reader.chat).toEqual([]);
    expect(reader.connected()).toBe(true);
  });

  it('reads the account once for a burst of events, and ignores an older answer that comes late', async () => {
    const reader = connect('s-reader', 'Reader', rooms);
    reader.age(IDENTITY_TTL_MS);
    let answerOld: (account: unknown) => void = () => undefined;
    vi.mocked(usersRepository.findAuthContextById).mockReturnValueOnce(
      new Promise((resolve) => (answerOld = resolve)) as never,
    );
    const old = [refreshSocketIdentity(reader.raw), refreshSocketIdentity(reader.raw)];
    expect(usersRepository.findAuthContextById).toHaveBeenCalledTimes(1);

    state.accounts['s-reader'] = { role: 'staff', rbacRole: 'Clerk', tokenVersion: 0 };
    await expect(refreshSocketIdentity(reader.raw, { force: true })).resolves.toBe(true);
    answerOld({ id: 's-reader', email: '', role: 'staff', rbacRole: 'Reader', tokenVersion: 0 });
    await Promise.all(old);

    await say('after');
    expect(reader.chat).toEqual([]);
  });
});

describe('disconnectWhenExpired', () => {
  it('ends the connection when its login token expires', () => {
    vi.useFakeTimers();
    const disconnect = vi.fn();
    disconnectWhenExpired({ on: vi.fn(), disconnect } as never, Date.now() + 60_000);
    vi.advanceTimersByTime(59_000);
    expect(disconnect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(disconnect).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });
});
