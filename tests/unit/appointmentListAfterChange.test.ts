import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { update, reschedule, cancel, query } = vi.hoisted(() => ({
  update: vi.fn(),
  reschedule: vi.fn(),
  cancel: vi.fn(),
  query: vi.fn(),
}));
vi.mock('@/modules/appointments/appointments.service.js', async (original) => ({
  ...(await original<object>()),
  updateAppointment: update,
  rescheduleAppointment: reschedule,
  cancelAppointment: cancel,
}));
// Rows are read with the real list SQL; only the database is faked.
vi.mock('@/db/pool.js', () => ({ pool: { query } }));
vi.mock('@/shared/services/timeZone.js', async (original) => ({
  ...(await original<object>()),
  databaseTimeZone: (tz: string | undefined) => Promise.resolve(tz ?? 'Asia/Kolkata'),
}));

import {
  cancelAppointment,
  rescheduleAppointment,
  updateAppointment,
} from '@/modules/appointments/appointments.controller.js';

const id = '3f2b6c1e-8a4d-4f7a-9b2c-1d5e6f7a8b9c';
const saved = { id, status: 'cancelled' };
const request = (q: Record<string, string> = {}) =>
  ({ query: q, params: { id }, body: {}, user: { id: 'admin', role: 'SUPER_ADMIN' } }) as unknown as Request;
function respond() {
  const res = { status: vi.fn(), json: vi.fn(), send: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}
type Answer = Record<string, unknown> & {
  list?: { row: Record<string, unknown> | null; meta: { total: number } };
};
const answer = (res: ReturnType<typeof respond>) => res.json.mock.calls[0]?.[0] as Answer | undefined;
const database = (rows: object[], total = 6) =>
  query.mockImplementation((text: string) =>
    Promise.resolve({ rows: /COUNT\(\*\)/i.test(text) ? [{ total, overall: total }] : rows }),
  );
const view = { paged: 'true', page: '1', limit: '25' };
const row = {
  id,
  tokenNumber: '7',
  patientName: 'Ravi',
  doctorName: 'Dr. Asha',
  status: 'cancelled',
  scheduledStart: new Date('2026-12-30T04:30:00.000Z'),
  scheduledEnd: new Date('2026-12-30T04:45:00.000Z'),
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T10:00:00.000Z'),
};
const edits = [
  ['an edit', updateAppointment, update],
  ['a reschedule', rescheduleAppointment, reschedule],
  ['a cancel', cancelAppointment, cancel],
] as const;
const run = (send: (typeof edits)[number][1], req: Request, res: ReturnType<typeof respond>) =>
  (send as (input: unknown, req: Request, res: Response) => Promise<void>)(
    { body: { reason: 'Away' } },
    req,
    res as unknown as Response,
  );

beforeEach(() => {
  vi.clearAllMocks();
  for (const [, , fn] of edits) fn.mockResolvedValue(saved);
  database([row]);
});

describe.each(edits)('Appointments: %s', (_name, send) => {
  it('answers with the appointment alone when no list view is sent', async () => {
    const res = respond();
    await run(send, request(), res);
    expect(answer(res)).toEqual({ status: 'success', data: saved });
    expect(query).not.toHaveBeenCalled();
  });

  it('adds the row as the table shows it, and the figures, for the view sent', async () => {
    const res = respond();
    await run(send, request(view), res);
    expect(answer(res)?.['data']).toEqual(saved);
    expect(answer(res)?.list?.row).toMatchObject({ id, patientName: 'Ravi', tokenNumber: '#7' });
    expect(answer(res)?.list?.meta).toMatchObject({ total: 6 });
  });

  it('still answers with the appointment when the list cannot be read', async () => {
    query.mockRejectedValue(new Error('db down'));
    const res = respond();
    await run(send, request(view), res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(answer(res)).toEqual({ status: 'success', data: saved });
  });
});
