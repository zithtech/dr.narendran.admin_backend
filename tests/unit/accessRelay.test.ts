import type { Namespace } from 'socket.io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Two server processes, as two separate copies of the modules (own caches, own
 * sockets), sharing one database: `db` is what is stored, `pg_notify` reaches the
 * notification handler of both, as Postgres does.
 */
const db = vi.hoisted(() => ({
  roles: {} as Record<string, Record<string, unknown>[]>,
  accounts: {} as Record<string, { role: string; rbacRole: string; tokenVersion: number }>,
  notify: vi.fn<(channel: string, payload: string) => void>(),
  /** Set to hold back the answer to the next permission query. */
  gate: null as Promise<void> | null,
}));

vi.mock('@/db/pool.js', () => ({
  pool: {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM rbac_roles WHERE')) return { rows: [{ name: params[0], is_system_role: false }] };
      if (sql.includes('FROM rbac_role_permissions')) {
        const rows = db.roles[String(params[0])] ?? [];
        const { gate } = db;
        db.gate = null;
        await gate;
        return { rows };
      }
      return { rows: [] };
    }),
  },
}));
vi.mock('@/db/query.js', () => ({
  query: vi.fn((sql: string, params: string[]) => {
    if (sql.includes('pg_notify')) db.notify(params[0]!, params[1]!);
    return Promise.resolve([]);
  }),
  queryOne: vi.fn(),
}));
vi.mock('@/modules/users/users.repository.js', () => ({
  findAuthContextById: (id: string) => {
    const account = db.accounts[id];
    return Promise.resolve(account ? { id, email: '', ...account } : null);
  },
}));

const CHAT = { module_slug: 'CHAT', can_read: true };

async function startProcess() {
  vi.resetModules();
  const relay = await import('@/socket/accessRelay.js');
  const { handleNotification } = await import('@/socket/chatRelay.js');
  const { sweepChatSockets, socketMayChat } = await import('@/modules/chat/chatAccess.js');
  const rbac = await import('@/modules/rbac/rbac.service.js');
  const accounts = await import('@/modules/users/accountChanges.js');

  const sockets = new Map<string, ReturnType<typeof makeSocket>>();
  const nsp = { sockets } as unknown as Namespace;
  // As initSocket does.
  relay.startAccessRelay();
  rbac.onEffectiveAccessChange(() => void sweepChatSockets(nsp));
  accounts.onAccountChange((id) => void sweepChatSockets(nsp, id));

  function connect(id: string) {
    const socket = makeSocket(id);
    sockets.set(id, socket);
    return socket;
  }
  return {
    relay,
    rbac,
    accounts,
    connect,
    handleNotification,
    mayRead: (socket: unknown) => socketMayChat(socket as never, 'read'),
  };
}

function makeSocket(id: string) {
  const account = db.accounts[id]!;
  const rooms = new Set([id, `user_${id}`, 'conversation_c1']);
  const socket = {
    id,
    connected: true,
    rooms,
    data: {
      userId: id,
      user: { id, role: account.role, rbacRole: account.rbacRole },
      session: { sub: id, email: '', role: account.role, tokenVersion: 0 },
      identityCheckedAt: Date.now(),
    },
    leave: (room: string) => rooms.delete(room),
    disconnect: () => {
      socket.connected = false;
    },
  };
  return socket;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('access changes reach the other server process', () => {
  let a: Awaited<ReturnType<typeof startProcess>>;
  let b: Awaited<ReturnType<typeof startProcess>>;

  beforeEach(async () => {
    db.roles = { Reader: [CHAT], Clerk: [] };
    db.accounts = { u1: { role: 'staff', rbacRole: 'Reader', tokenVersion: 0 } };
    db.gate = null;
    a = await startProcess();
    b = await startProcess();
    db.notify.mockReset().mockImplementation((channel, payload) => {
      a.handleNotification({ channel, payload });
      b.handleNotification({ channel, payload });
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('takes a socket on B out of its chats when its role loses Chat on A', async () => {
    const socket = b.connect('u1');
    expect(await b.mayRead(socket)).toBe(true); // B has now cached the permission

    db.roles['Reader'] = [{ module_slug: 'CHAT' }];
    a.rbac.invalidateEffectiveAccessCache();
    await settle();

    expect(socket.rooms.has('conversation_c1')).toBe(false);
    expect(await b.mayRead(socket)).toBe(false);
    expect(await b.rbac.rbacService.hasPermission('Reader', 'CHAT', 'read')).toBe(false);
  });

  it('applies a new role given to the account on A, and disconnects a deleted one', async () => {
    const socket = b.connect('u1');
    db.accounts['u1'] = { role: 'staff', rbacRole: 'Clerk', tokenVersion: 0 };
    a.accounts.notifyAccountChange('u1');
    await settle();
    expect(socket.rooms.has('conversation_c1')).toBe(false);
    expect(socket.connected).toBe(true);

    delete db.accounts['u1'];
    a.accounts.notifyAccountChange('u1');
    await settle();
    expect(socket.connected).toBe(false);
  });

  it('announces a change once: a process neither repeats what it received nor handles its own twice', async () => {
    a.accounts.notifyAccountChange('u1');
    a.rbac.invalidateEffectiveAccessCache();
    await settle();
    expect(db.notify).toHaveBeenCalledTimes(2);
  });

  it('ignores malformed notices', () => {
    for (const payload of [undefined, '', 'x', 'null', '[]', '{"kind":"account"}', '{"kind":"account","id":5}']) {
      expect(() => b.handleNotification({ channel: 'hms_access_events', payload })).not.toThrow();
    }
  });

  it('checks everything again when the listening connection comes back', async () => {
    const socket = b.connect('u1');
    expect(await b.mayRead(socket)).toBe(true);
    db.notify.mockReset(); // B is not listening: the notice is lost
    db.roles['Reader'] = [];
    a.rbac.invalidateEffectiveAccessCache();
    await settle();
    expect(socket.rooms.has('conversation_c1')).toBe(true);

    b.relay.resyncAccess();
    await settle();
    expect(socket.rooms.has('conversation_c1')).toBe(false);
  });

  it('without any notice, a revoked permission or role stops working within 10 seconds', async () => {
    vi.useFakeTimers();
    const socket = b.connect('u1');
    expect(await b.mayRead(socket)).toBe(true);
    db.notify.mockReset();
    db.roles['Reader'] = [];

    vi.advanceTimersByTime(9_000);
    expect(await b.mayRead(socket)).toBe(true); // the accepted delay
    vi.advanceTimersByTime(1_000);
    expect(await b.mayRead(socket)).toBe(false);

    db.roles['Reader'] = [CHAT];
    vi.advanceTimersByTime(10_000);
    expect(await b.mayRead(socket)).toBe(true);
    db.accounts['u1'] = { role: 'staff', rbacRole: 'Clerk', tokenVersion: 0 };
    vi.advanceTimersByTime(10_000);
    expect(await b.mayRead(socket)).toBe(false);
  });

  it('does not cache a permission that was read just before it was revoked', async () => {
    let answer: () => void = () => undefined;
    db.gate = new Promise<void>((resolve) => (answer = resolve));
    const reading = b.rbac.rbacService.hasPermission('Reader', 'CHAT', 'read');
    await settle(); // the old rows are read, their answer is on its way

    db.roles['Reader'] = [];
    a.rbac.invalidateEffectiveAccessCache();
    answer();
    await reading;
    expect(await b.rbac.rbacService.hasPermission('Reader', 'CHAT', 'read')).toBe(false);
  });
});
