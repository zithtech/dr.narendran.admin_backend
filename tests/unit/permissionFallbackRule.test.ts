import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * The fallback rule shared with the web admin (PermissionContext's canWithFallback):
 * a row on the module that grants anything decides alone; with respectDenial a
 * module cleared on purpose stays closed; otherwise a fallback module opens it.
 */

const state = vi.hoisted((): { rows: Record<string, unknown>[] } => ({ rows: [] }));

vi.mock('@/db/pool.js', () => ({
  pool: {
    connect: vi.fn(),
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
    req.user = { id: 'u1', email: 'u@example.test', role: 'admin', rbacRole: 'Front Desk' } as never;
    next();
  },
}));
// Every handler answers 200: these tests are about the permission guards in front of them.
vi.mock('@/modules/attendance/attendance.controller.js', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const ok = (_req: Request, res: Response) => res.json({ ok: true });
  return Object.fromEntries(Object.keys(real).map((name) => [name, ok]));
});

import { attendanceRouter } from '@/modules/attendance/attendance.routes.js';
import { invalidateEffectiveAccessCache, rbacService } from '@/modules/rbac/rbac.service.js';

const app = express();
app.use(express.json());
app.use('/attendance', attendanceRouter);
app.use((err: { statusCode?: number; message: string }, _req: Request, res: Response, _next: NextFunction) => {
  res.status(err.statusCode ?? 500).json({ error: err.message });
});

const grant = (...rows: Record<string, unknown>[]) => {
  state.rows = rows;
  invalidateEffectiveAccessCache();
};
/** [see own attendance, punch] */
const ownAttendance = async () => [
  (await request(app).get('/attendance/today-status')).status,
  (await request(app).post('/attendance/punch').send({})).status,
];
const off = (module_slug: string) => ({ module_slug });

beforeEach(() => grant());

describe('own attendance follows Attendance & Shifts (ATTENDANCE), else Doctor Attendance', () => {
  it('is open to an Attendance role with Create', async () => {
    grant({ module_slug: 'ATTENDANCE', can_read: true, can_create: true });
    expect(await ownAttendance()).toEqual([200, 200]);
  });

  it('lets an Attendance role with Read only view, not punch', async () => {
    grant({ module_slug: 'ATTENDANCE', can_read: true });
    expect(await ownAttendance()).toEqual([200, 403]);
  });

  it('stays open to a role saved with Doctor Attendance, which the role editor no longer shows', async () => {
    grant({ module_slug: 'DOCTOR_ATTENDANCE', can_read: true, can_create: true });
    expect(await ownAttendance()).toEqual([200, 200]);
    grant(off('ATTENDANCE'), { module_slug: 'DOCTOR_ATTENDANCE', can_read: true });
    expect(await ownAttendance()).toEqual([200, 403]);
  });

  it('is not closed by an all-off Doctor Attendance row (older role saves)', async () => {
    grant(off('DOCTOR_ATTENDANCE'), { module_slug: 'ATTENDANCE', can_read: true, can_create: true });
    expect(await ownAttendance()).toEqual([200, 200]);
  });

  it('ignores a read-only Doctor Attendance row: Attendance with Create punches', async () => {
    grant(
      { module_slug: 'DOCTOR_ATTENDANCE', can_read: true },
      { module_slug: 'ATTENDANCE', can_read: true, can_create: true },
    );
    expect(await ownAttendance()).toEqual([200, 200]);
  });

  it('is closed to a role with no grant', async () => {
    expect(await ownAttendance()).toEqual([403, 403]);
  });
});

describe('respectDenial', () => {
  const canSend = (respectDenial: boolean) =>
    rbacService.hasPermission('Front Desk', 'CHAT', 'create', ['SUPPORT'], { respectDenial });

  it('keeps a module cleared on purpose closed to its fallbacks, only when asked', async () => {
    grant(off('CHAT'), { module_slug: 'SUPPORT', can_read: true, can_create: true });
    expect(await canSend(true)).toBe(false);
    expect(await canSend(false)).toBe(true);
  });

  it('still lets a fallback open a module the role has no row for', async () => {
    grant({ module_slug: 'SUPPORT', can_read: true, can_create: true });
    expect(await canSend(true)).toBe(true);
  });
});
