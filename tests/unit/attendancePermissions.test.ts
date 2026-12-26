import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));

vi.mock('@/db/pool.js', () => ({
  pool: {
    connect: vi.fn(),
    // Real RBAC service over an in-memory custom role that has only state.rows.
    query: vi.fn((sql: string) => {
      if (sql.includes('FROM rbac_roles WHERE')) {
        return Promise.resolve({ rows: [{ name: 'Front Desk', is_system_role: false }] });
      }
      if (sql.includes('FROM rbac_role_permissions')) return Promise.resolve({ rows: state.rows });
      return Promise.resolve({ rows: [] });
    }),
  },
}));
vi.mock('@/http/middleware/authenticate.js', () => ({
  requireAuth: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'user-1', email: 'user@example.test', role: 'doctor', rbacRole: 'Front Desk' };
    next();
  },
}));
vi.mock('@/modules/attendance/attendance.service.js', () => ({
  getTodayStatus: vi.fn(() => Promise.resolve({})),
  punch: vi.fn(() => Promise.resolve({})),
  getMyHistory: vi.fn(() => Promise.resolve({})),
  submitRegularization: vi.fn(() => Promise.resolve({})),
  getMyRegularizations: vi.fn(() => Promise.resolve([])),
}));

import { attendanceRouter } from '@/modules/attendance/attendance.routes.js';
import * as service from '@/modules/attendance/attendance.service.js';
import { AVAILABLE_MODULES, invalidateEffectiveAccessCache } from '@/modules/rbac/rbac.service.js';

const app = express();
app.use(express.json());
app.use('/attendance', attendanceRouter);
app.use((err: { statusCode?: number; status?: number; message: string }, _req: Request, res: Response, _next: NextFunction) => {
  res.status(err.statusCode ?? err.status ?? 500).json({ error: err.message });
});

const READS = ['today-status', 'my-history', 'my-requests'];
const read = async (path: string) => (await request(app).get(`/attendance/${path}`)).status;
const punch = async (punchType = 'IN') =>
  (await request(app).post('/attendance/punch').send({ punchType })).status;
const regularize = async () =>
  (await request(app).post('/attendance/regularize').send({ date: '2026-12-01', reason: 'Forgot' })).status;

describe('Own attendance needs an RBAC permission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateEffectiveAccessCache();
    state.rows = [];
  });

  it('refuses everything to a role with no permissions', async () => {
    for (const path of READS) expect(await read(path)).toBe(403);
    for (const type of ['IN', 'OUT', 'BREAK_START', 'BREAK_END']) expect(await punch(type)).toBe(403);
    expect(await regularize()).toBe(403);
    expect(service.punch).not.toHaveBeenCalled();
    expect(service.submitRegularization).not.toHaveBeenCalled();
  });

  it('Attendance & Shifts: Read only views, Create also punches', async () => {
    const slug = 'ATTENDANCE';
    state.rows = [{ module_slug: slug, can_read: true }];
    for (const path of READS) expect(await read(path)).toBe(200);
    expect(await punch()).toBe(403);
    expect(await regularize()).toBe(403);

    state.rows = [{ module_slug: slug, can_read: true, can_create: true }];
    invalidateEffectiveAccessCache();
    expect(await punch()).toBe(200);
    expect(await regularize()).toBe(201);
  });

  it('a role still on Doctor Attendance keeps its own attendance, and gets nobody else’s', async () => {
    state.rows = [{ module_slug: 'DOCTOR_ATTENDANCE', can_read: true, can_create: true }];
    for (const path of READS) expect(await read(path)).toBe(200);
    expect(await punch()).toBe(200);
    for (const path of ['records', 'dashboard', 'shifts', 'regularizations', 'export']) {
      expect(await read(`admin/${path}`)).toBe(403);
    }
    expect((await request(app).post('/attendance/admin/manual-entry').send({})).status).toBe(403);
  });

  it('registers DASHBOARD once, so a role can be granted it', () => {
    expect(AVAILABLE_MODULES.filter((m) => m.slug === 'DASHBOARD')).toHaveLength(1);
  });
});
