import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { update, updateStatus, remove, query, canSeeShifts, people } = vi.hoisted(() => ({
  update: vi.fn(),
  updateStatus: vi.fn(),
  remove: vi.fn(),
  query: vi.fn(),
  canSeeShifts: vi.fn(),
  people: vi.fn(),
}));
vi.mock('@/modules/staff/staff.service.js', async (original) => ({
  ...(await original<object>()),
  updateStaff: update,
  updateStaffStatus: updateStatus,
  deleteStaff: remove,
}));
vi.mock('@/modules/rbac/rbac.service.js', () => ({ rbacService: { hasPermission: canSeeShifts } }));
vi.mock('@/modules/shifts/shifts.service.js', () => ({ listPeople: people }));
// Rows and pages are read with the real list SQL; only the database is faked.
vi.mock('@/db/pool.js', () => ({ pool: { query } }));
vi.mock('@/shared/services/timeZone.js', async (original) => ({
  ...(await original<object>()),
  databaseTimeZone: (tz: string | undefined) => Promise.resolve(tz ?? 'Asia/Kolkata'),
}));

import { deleteStaff, updateStaff, updateStaffStatus } from '@/modules/staff/staff.controller.js';

const id = '3f2b6c1e-8a4d-4f7a-9b2c-1d5e6f7a8b9c';
const saved = { id, name: 'Mary Thomas', status: 'ACTIVE' };
const request = (q: Record<string, string> = {}, body: object = { name: 'Mary Thomas' }) =>
  ({ query: q, params: { id }, body, user: { id: 'admin', role: 'SUPER_ADMIN' } }) as unknown as Request;
function respond() {
  const res = { status: vi.fn(), json: vi.fn(), send: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}
type Answer = Record<string, unknown> & {
  list?: { row?: Record<string, unknown> | null; data?: Record<string, unknown>[]; meta: { total: number } };
};
const answer = (res: ReturnType<typeof respond>) => res.json.mock.calls[0]?.[0] as Answer | undefined;
const database = (rows: object[], total = 6) =>
  query.mockImplementation((text: string) =>
    Promise.resolve({ rows: /COUNT\(\*\)/i.test(text) ? [{ total, overall: total }] : rows }),
  );
const view = { paged: 'true', page: '1', limit: '25' };
const at = new Date('2026-12-01T10:00:00.000Z');
const row = (rowId: string, name: string) => ({
  id: rowId,
  staff_code: 'STF-001',
  name,
  role: 'Nurse',
  documents: [],
  joining_date: at,
  created_at: at,
  updated_at: at,
});

beforeEach(() => {
  vi.clearAllMocks();
  update.mockResolvedValue(saved);
  updateStatus.mockResolvedValue({ ...saved, status: 'INACTIVE' });
  remove.mockResolvedValue(undefined);
  canSeeShifts.mockResolvedValue(false);
  people.mockResolvedValue({ users: [] });
  database([row(id, 'Mary Thomas')]);
});

describe('Staff: an edit', () => {
  it('answers with the staff member alone when no list view is sent', async () => {
    const res = respond();
    await updateStaff(request(), res as unknown as Response);
    expect(answer(res)).toEqual({ status: 'success', data: saved });
    expect(query).not.toHaveBeenCalled();
  });

  it("adds the table's row, as the list shows it, and the view's figures", async () => {
    const res = respond();
    await updateStaff(request(view), res as unknown as Response);
    expect(answer(res)?.['data']).toEqual(saved);
    expect(answer(res)?.list?.row).toMatchObject({ id, name: 'Mary Thomas', staffCode: 'STF-001' });
    expect(answer(res)?.list?.meta.total).toBe(6);
  });

  it("works today's shifts in for a caller who may see them", async () => {
    canSeeShifts.mockResolvedValue(true);
    const res = respond();
    await updateStaff(request(view), res as unknown as Response);
    expect(people).toHaveBeenCalledOnce();
    expect(answer(res)?.list?.row).toMatchObject({ id });
  });

  it('a status change adds the row too', async () => {
    const res = respond();
    await updateStaffStatus(request(view, { status: 'INACTIVE' }), res as unknown as Response);
    expect(answer(res)?.['data']).toMatchObject({ status: 'INACTIVE' });
    expect(answer(res)?.list?.row).toMatchObject({ id });
  });

  it('still answers with the saved staff member when the list cannot be read', async () => {
    query.mockRejectedValue(new Error('db down'));
    const res = respond();
    await updateStaff(request(view), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(answer(res)).toEqual({ status: 'success', data: saved });
  });
});

describe('Staff: a delete', () => {
  it('answers with the message alone when no list view is sent', async () => {
    const res = respond();
    await deleteStaff(request(), res as unknown as Response);
    expect(answer(res)).toEqual({ status: 'success', message: 'Staff member deleted successfully.' });
  });

  it('adds the page the table shows now', async () => {
    database([row('s2', 'Rajesh Kumar')], 5);
    const res = respond();
    await deleteStaff(request(view), res as unknown as Response);
    expect(answer(res)?.list?.data).toEqual([expect.objectContaining({ id: 's2', name: 'Rajesh Kumar' })]);
    expect(answer(res)?.list?.meta.total).toBe(5);
  });

  it('still answers success when the page cannot be read', async () => {
    query.mockRejectedValue(new Error('db down'));
    const res = respond();
    await deleteStaff(request(view), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(answer(res)).toEqual({ status: 'success', message: 'Staff member deleted successfully.' });
  });
});
