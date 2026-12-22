import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted((): {
  rows: Record<string, unknown>[];
  user: Record<string, string>;
  account: Record<string, string>;
} => ({
  rows: [] as Record<string, unknown>[],
  account: {},
  user: { id: 'u1', email: 'u@example.test', role: 'patient' },
}));

vi.mock('@/db/pool.js', () => ({
  pool: {
    connect: vi.fn(),
    // Real RBAC service over an in-memory role that has only state.rows.
    query: vi.fn((sql: string) => {
      if (sql.includes('FROM rbac_roles WHERE')) {
        return Promise.resolve({ rows: [{ name: 'Role', is_system_role: false }] });
      }
      if (sql.includes('FROM rbac_role_permissions')) return Promise.resolve({ rows: state.rows });
      return Promise.resolve({ rows: [] });
    }),
  },
}));
vi.mock('@/http/middleware/authenticate.js', () => ({
  requireAuth: (req: Request, _res: Response, next: NextFunction) => {
    req.user = state.user as never;
    next();
  },
}));
// The account behind a socket, as stored now.
vi.mock('@/modules/users/users.repository.js', () => ({
  findAuthContextById: vi.fn(() => Promise.resolve({ tokenVersion: 0, ...state.account })),
}));
vi.mock('@/modules/chat/chat.controller.js', () => ({
  chatController: new Proxy({}, { get: () => (_req: Request, res: Response) => res.json({ ok: true }) }),
}));

import { chatRouter } from '@/modules/chat/chat.routes.js';
import { chatService } from '@/modules/chat/chat.service.js';
import { guardChatSocket, mayListPatientDirectory } from '@/modules/chat/chatAccess.js';
import { invalidateEffectiveAccessCache } from '@/modules/rbac/rbac.service.js';

const app = express();
app.use(express.json());
app.use('/chat', chatRouter);
app.use((err: { statusCode?: number; status?: number; message: string }, _req: Request, res: Response, _next: NextFunction) => {
  res.status(err.statusCode ?? err.status ?? 500).json({ error: err.message });
});

const grant = (...rows: Record<string, unknown>[]) => {
  state.rows = rows;
  invalidateEffectiveAccessCache();
};
const list = async () => (await request(app).get('/chat/conversations')).status;
const start = async () => (await request(app).post('/chat/conversations').send({})).status;
const remove = async () => (await request(app).delete('/chat/conversations/c1/messages/m1')).status;

const SUPPORT = { module_slug: 'SUPPORT', can_read: true, can_create: true };

beforeEach(() => {
  state.user = { id: 'u1', email: 'u@example.test', role: 'patient' };
  grant();
});

describe('chat API', () => {
  // Chat is patient self-service (PATIENT_SELF_SERVICE_PERMISSIONS): on by default,
  // closed only by an explicit Chat row in the patient role's matrix.
  it('gives a patient Chat by default, and an all-off Chat row closes it even with a support permission', async () => {
    expect([await list(), await start(), await remove()]).toEqual([200, 200, 200]);
    grant({ module_slug: 'CHAT' }, SUPPORT);
    expect([await list(), await start(), await remove()]).toEqual([403, 403, 403]);
  });

  it('gives a patient exactly the Chat actions that are granted', async () => {
    grant({ module_slug: 'CHAT', can_read: true });
    expect([await list(), await start(), await remove()]).toEqual([200, 403, 403]);
    grant({ module_slug: 'CHAT', can_read: true, can_create: true });
    expect([await list(), await start(), await remove()]).toEqual([200, 200, 403]);
    grant({ module_slug: 'CHAT', can_read: true, can_delete: true });
    expect(await remove()).toBe(200);
  });

  it('keeps the support fallback for staff', async () => {
    state.user = { id: 'u2', email: 's@example.test', role: 'staff', rbacRole: 'Front Desk' };
    grant(SUPPORT);
    expect([await list(), await start(), await remove()]).toEqual([200, 200, 403]);
  });

  it('never lets a support permission override Chat cleared in the role', async () => {
    state.user = { id: 'u2', email: 's@example.test', role: 'staff', rbacRole: 'Front Desk' };
    grant({ module_slug: 'CHAT' }, SUPPORT, { module_slug: 'PATIENT_SUPPORT', can_read: true, can_create: true });
    expect([await list(), await start(), await remove()]).toEqual([403, 403, 403]);
  });
});

describe('patient directory', () => {
  const patients = async () => (await request(app).get('/chat/patients')).status;
  const staff = { id: 'u2', email: 's@example.test', role: 'staff', rbacRole: 'Front Desk' };

  it('is closed to staff who read chat only through a support permission', async () => {
    state.user = staff;
    grant(SUPPORT);
    expect(await list()).toBe(200);
    expect(await patients()).toBe(403);
  });

  it('is open to staff granted Chat itself, or the Patients module', async () => {
    state.user = staff;
    grant({ module_slug: 'CHAT', can_read: true });
    expect(await patients()).toBe(200);
    grant(SUPPORT, { module_slug: 'PATIENTS', can_read: true });
    expect(await patients()).toBe(200);
  });

  it('is closed when Patients is switched off for the role, whatever Chat allows', async () => {
    state.user = staff;
    grant({ module_slug: 'CHAT', can_read: true, can_create: true }, { module_slug: 'PATIENTS' });
    expect(await list()).toBe(200);
    expect(await patients()).toBe(403);
    await expect(mayListPatientDirectory(staff)).resolves.toBe(false);
  });

  it('is closed to patients, who may still use their own chat', async () => {
    expect(await list()).toBe(200);
    expect(await patients()).toBe(403);
  });

  it('leaves patients out of the recipient list for a caller without it', async () => {
    const getPatients = vi.spyOn(chatService, 'getPatients').mockResolvedValue([{ id: 'p1' } as never]);
    vi.spyOn(chatService, 'getDoctors').mockResolvedValue([]);
    vi.spyOn(chatService, 'getOtherUsers').mockResolvedValue([]);
    const call = (category: string | undefined, includePatients: boolean) =>
      chatService.getRecipients('u2', 'admin', category, undefined, undefined, { includePatients });

    await expect(call(undefined, false)).resolves.toEqual({ doctors: [], patients: [], others: [] });
    await expect(call('patients', false)).rejects.toThrow(/patient list/);
    expect(getPatients).not.toHaveBeenCalled();
    await expect(call(undefined, true)).resolves.toMatchObject({ patients: [{ id: 'p1' }] });
    vi.restoreAllMocks();
  });
});

describe('chat socket', () => {
  type Middleware = (packet: unknown[], next: () => void) => void;
  const connect = (user: Record<string, string>) => {
    let middleware: Middleware | undefined;
    const emit = vi.fn();
    const rooms = new Set<string>(['s1']);
    guardChatSocket({
      id: 's1',
      data: {
        user,
        session: { sub: 'u1', email: '', role: user['role'], tokenVersion: 0 },
        identityCheckedAt: Date.now(),
      },
      rooms,
      leave: (room: string) => rooms.delete(room),
      emit,
      use: (fn: Middleware) => (middleware = fn),
    } as never);
    const passed: string[] = [];
    const send = (event: string, callback?: unknown) =>
      middleware?.([event, {}, ...(callback ? [callback] : [])], () => passed.push(event));
    return { send, passed, emit };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it('stops a patient whose Chat is switched off and says why', async () => {
    grant({ module_slug: 'CHAT' });
    const { send, passed, emit } = connect(state.user);
    const callback = vi.fn();
    for (const event of ['chat:join', 'CHAT_OPENED', 'chat:read', 'chat:typing:start', 'chat:delete']) send(event);
    send('chat:send', callback);
    await settle();
    expect(passed).toEqual([]);
    expect(callback).toHaveBeenCalledWith({ success: false, error: expect.stringContaining('create permission') });
    expect(emit).toHaveBeenCalledWith('chat:error', expect.objectContaining({ code: 'FORBIDDEN' }));
  });

  it('follows the permission while connected and keeps the order of events', async () => {
    grant({ module_slug: 'CHAT', can_read: true, can_create: true });
    const { send, passed } = connect(state.user);
    for (const event of ['chat:join', 'chat:send', 'chat:leave']) send(event);
    await settle();
    expect(passed).toEqual(['chat:join', 'chat:send', 'chat:leave']);
    grant({ module_slug: 'CHAT' });
    send('chat:send');
    await settle();
    expect(passed).toHaveLength(3);
  });

  it('checks staff too: nothing without a permission, support opens it except deleting', async () => {
    const { send, passed, emit } = connect({ role: 'staff', rbacRole: 'Front Desk' });
    const events = ['chat:join', 'chat:send', 'chat:delete'];
    for (const event of events) send(event);
    await settle();
    expect(passed).toEqual([]);
    grant(SUPPORT);
    for (const event of events) send(event);
    await settle();
    expect(passed).toEqual(['chat:join', 'chat:send']);
    expect(emit).toHaveBeenLastCalledWith(
      'chat:error',
      expect.objectContaining({ message: expect.stringContaining('delete permission') }),
    );
  });

  it('closes the socket to staff whose Chat is cleared, whatever their support permission', async () => {
    grant({ module_slug: 'CHAT' }, SUPPORT);
    const { send, passed } = connect({ role: 'staff', rbacRole: 'Front Desk' });
    for (const event of ['chat:join', 'chat:send']) send(event);
    await settle();
    expect(passed).toEqual([]);
  });

  it('lets a staff role with Chat Read only view, and a super admin do everything', async () => {
    grant({ module_slug: 'CHAT', can_read: true }, SUPPORT);
    const reader = connect({ role: 'staff', rbacRole: 'Front Desk' });
    const admin = connect({ role: 'SUPER_ADMIN' });
    for (const event of ['chat:join', 'chat:send', 'chat:delete']) {
      reader.send(event);
      admin.send(event);
    }
    await settle();
    expect(reader.passed).toEqual(['chat:join']);
    expect(admin.passed).toEqual(['chat:join', 'chat:send', 'chat:delete']);
  });
});
