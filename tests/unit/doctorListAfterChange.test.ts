import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { updateDoctor, deleteDoctor, completeDoctors, statuses, query } = vi.hoisted(() => ({
  updateDoctor: vi.fn(),
  deleteDoctor: vi.fn(),
  completeDoctors: vi.fn(),
  statuses: vi.fn(),
  query: vi.fn(),
}));
vi.mock('@/modules/doctors/doctors.service.js', async (original) => ({
  ...(await original<object>()),
  doctorsService: { updateDoctor, deleteDoctor, completeDoctors },
}));
vi.mock('@/modules/onboarding/onboardingEmail.service.js', async (original) => ({
  ...(await original<object>()),
  listOnboardingStatuses: statuses,
}));
// Rows and pages are read with the real list SQL; only the database is faked.
vi.mock('@/db/pool.js', () => ({ pool: { query } }));
vi.mock('@/shared/services/timeZone.js', async (original) => ({
  ...(await original<object>()),
  databaseTimeZone: (tz: string | undefined) => Promise.resolve(tz ?? 'Asia/Kolkata'),
}));

import { DoctorsController } from '@/modules/doctors/doctors.controller.js';

const id = '3f2b6c1e-8a4d-4f7a-9b2c-1d5e6f7a8b9c';
const body = { name: 'Asha Menon', hospital_id: '6a1f2b3c-4d5e-4f60-8a9b-0c1d2e3f4a5b', status: 'ACTIVE' };
const request = (q: Record<string, string> = {}) =>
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
const view = { paged: 'true', page: '1', limit: '25' };
const at = new Date('2026-12-01T10:00:00.000Z');
const row = { id, name: 'Asha Menon', status: 'ACTIVE', created_at: at, updated_at: at };
const sent = { entityId: id, status: 'SENT' };

beforeEach(() => {
  vi.clearAllMocks();
  updateDoctor.mockResolvedValue({ id, name: 'Asha Menon' });
  deleteDoctor.mockResolvedValue(true);
  completeDoctors.mockImplementation((_client: unknown, rows: object[]) =>
    Promise.resolve(rows.map((r) => ({ ...r, completed: true }))),
  );
  statuses.mockResolvedValue([sent]);
  query.mockImplementation((text: string) =>
    // The doctors' rows count their appointments too: the page query is the one with a LIMIT.
    Promise.resolve({ rows: /\bLIMIT\b/i.test(text) ? [row] : [{ total: 4, overall: 4 }] }),
  );
});

describe('Doctors: an edit', () => {
  it('answers with the doctor alone when no list view is sent', async () => {
    const res = respond();
    await DoctorsController.update(request(), res as unknown as Response);
    expect(answer(res)).toEqual({ status: 'success', data: { id, name: 'Asha Menon' } });
    expect(statuses).not.toHaveBeenCalled();
  });

  it('adds the completed row, the figures and the email status for the view sent', async () => {
    const res = respond();
    await DoctorsController.update(request(view), res as unknown as Response);
    expect(answer(res)?.list?.row).toMatchObject({ id, name: 'Asha Menon', completed: true });
    expect(answer(res)?.list?.meta).toMatchObject({ total: 4 });
    expect(answer(res)?.['onboarding']).toEqual(sent);
  });

  it('still answers with the doctor when the list cannot be read', async () => {
    query.mockRejectedValue(new Error('db down'));
    statuses.mockRejectedValue(new Error('db down'));
    const res = respond();
    await DoctorsController.update(request(view), res as unknown as Response);
    expect(answer(res)).toEqual({ status: 'success', data: { id, name: 'Asha Menon' } });
  });
});

describe('Doctors: a delete', () => {
  it('answers 204 when no list view is sent', async () => {
    const res = respond();
    await DoctorsController.delete(request(), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(204);
  });

  it('answers with the page the table shows now, its rows completed', async () => {
    const res = respond();
    await DoctorsController.delete(request(view), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(answer(res)?.list?.data).toEqual([expect.objectContaining({ id, completed: true })]);
  });
});
