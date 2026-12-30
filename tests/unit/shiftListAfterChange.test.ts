import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { create, update, setStatus, remove, listShifts, getMeta } = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  setStatus: vi.fn(),
  remove: vi.fn(),
  listShifts: vi.fn(),
  getMeta: vi.fn(),
}));
vi.mock('@/modules/shifts/shifts.service.js', async (original) => ({
  ...(await original<object>()),
  createShift: create,
  updateShift: update,
  setShiftStatus: setStatus,
  deleteShift: remove,
  listShifts,
  getMeta,
}));

import { createShift, deleteShift, setShiftStatus, updateShift } from '@/modules/shifts/shifts.controller.js';

const shift = (id: string, name: string, over: object = {}) => ({
  id,
  name,
  code: id.toUpperCase(),
  shift_type: 'REGULAR',
  start_time: '09:00:00',
  end_time: '17:00:00',
  is_active: true,
  created_at: '2026-12-01T10:00:00.000Z',
  working_minutes: 480,
  active_assignments: 0,
  applicable_roles: [],
  ...over,
});
const body = {
  name: 'General Day Shift',
  code: 'GEN',
  category: 'MORNING',
  startTime: '09:00',
  endTime: '17:00',
  breakMinutes: 0,
  gracePeriodMinutes: 15,
  colorCode: '#0f766e',
  isActive: true,
};
const request = (q: Record<string, string> = {}, b: object = body) =>
  ({ query: q, params: { id: 'gen' }, body: b, user: { id: 'admin' } }) as unknown as Request;
function respond() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}
type Answer = Record<string, unknown> & {
  list?: { row?: Record<string, unknown> | null; data?: Record<string, unknown>[]; meta: { total: number } };
  shiftMeta?: unknown;
};
const answer = (res: ReturnType<typeof respond>) => res.json.mock.calls[0]?.[0] as Answer | undefined;
const view = { paged: 'true', page: '1', limit: '25', tz: 'Asia/Kolkata' };
const reference = { roles: ['NURSE'], departments: [], branches: [], categories: [], assignmentTypes: [], today: '2026-12-28' };

beforeEach(() => {
  vi.clearAllMocks();
  const changed = shift('gen', 'General Day Shift');
  create.mockResolvedValue(changed);
  update.mockResolvedValue(changed);
  setStatus.mockResolvedValue({ ...changed, is_active: false });
  remove.mockResolvedValue(undefined);
  listShifts.mockResolvedValue([changed, shift('eve', 'Evening Shift'), shift('ngt', 'Night Shift', { is_active: false })]);
  getMeta.mockResolvedValue(reference);
});

describe('Shifts: an edit', () => {
  it('answers with the shift alone when no list view is sent', async () => {
    const res = respond();
    await updateShift(request(), res as unknown as Response);
    expect(answer(res)).toEqual({ status: 'success', data: shift('gen', 'General Day Shift') });
    expect(listShifts).not.toHaveBeenCalled();
    expect(getMeta).not.toHaveBeenCalled();
  });

  it("adds the table's row, the view's figures and the reference data", async () => {
    const res = respond();
    await updateShift(request(view), res as unknown as Response);
    expect(answer(res)?.list?.row).toMatchObject({ id: 'gen', name: 'General Day Shift' });
    expect(answer(res)?.list?.meta).toMatchObject({ total: 3, overall: 3 });
    expect(answer(res)?.shiftMeta).toEqual(reference);
  });

  it('sends no row when the shift left the view (a filter it no longer matches)', async () => {
    const res = respond();
    await updateShift(request({ ...view, filters: '{"status":["INACTIVE"]}' }), res as unknown as Response);
    expect(answer(res)?.list).toMatchObject({ row: null, meta: { total: 1 } });
  });

  it('a status change adds the row too', async () => {
    listShifts.mockResolvedValue([shift('gen', 'General Day Shift', { is_active: false })]);
    const res = respond();
    await setShiftStatus(request(view, { isActive: false }), res as unknown as Response);
    expect(answer(res)?.list?.row).toMatchObject({ id: 'gen', is_active: false });
  });

  it('still answers with the shift when the list and meta cannot be read', async () => {
    listShifts.mockRejectedValue(new Error('db down'));
    getMeta.mockRejectedValue(new Error('db down'));
    const res = respond();
    await updateShift(request(view), res as unknown as Response);
    expect(answer(res)).toEqual({ status: 'success', data: shift('gen', 'General Day Shift') });
  });
});

describe('Shifts: a new shift and a delete', () => {
  it('a new shift brings only the reference data (the table loads its place itself)', async () => {
    const res = respond();
    await createShift(request({ paged: 'true' }), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(answer(res)?.shiftMeta).toEqual(reference);
    expect(answer(res)?.list).toBeUndefined();
    expect(listShifts).not.toHaveBeenCalled();
  });

  it('a delete adds the page the table shows now', async () => {
    listShifts.mockResolvedValue([shift('eve', 'Evening Shift'), shift('ngt', 'Night Shift')]);
    const res = respond();
    await deleteShift(request(view), res as unknown as Response);
    expect(answer(res)?.list?.data?.map((s) => s['id'])).toEqual(['eve', 'ngt']);
    expect(answer(res)?.list?.meta.total).toBe(2);
    expect(answer(res)?.shiftMeta).toEqual(reference);
  });

  it('a delete sends no page when the view is past the end now', async () => {
    const res = respond();
    await deleteShift(request({ ...view, page: '2' }), res as unknown as Response);
    expect(answer(res)?.list).toBeUndefined();
    expect(answer(res)?.shiftMeta).toEqual(reference);
  });
});
