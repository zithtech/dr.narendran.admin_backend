import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { deletePatient, completePatient, query } = vi.hoisted(() => ({
  deletePatient: vi.fn(),
  completePatient: vi.fn(),
  query: vi.fn(),
}));
vi.mock('@/modules/patients/patients.service.js', async (original) => {
  const real = await original<{ patientsService: object }>();
  return {
    ...real,
    patientsService: Object.assign(Object.create(real.patientsService), {
      deletePatient,
      completePatient,
    }),
  };
});
// Pages are read with the real list SQL; only the database is faked.
vi.mock('@/db/pool.js', () => ({ pool: { query } }));
vi.mock('@/shared/services/timeZone.js', async (original) => ({
  ...(await original<object>()),
  databaseTimeZone: (tz: string | undefined) => Promise.resolve(tz ?? 'Asia/Kolkata'),
}));

import { PatientsController } from '@/modules/patients/patients.controller.js';

const id = '3f2b6c1e-8a4d-4f7a-9b2c-1d5e6f7a8b9c';
const request = (q: Record<string, string> = {}) =>
  ({ query: q, params: { id }, user: { id: 'admin', role: 'SUPER_ADMIN' } }) as unknown as Request;
function respond() {
  const res = { status: vi.fn(), json: vi.fn(), send: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}
const view = { paged: 'true', page: '1', limit: '25' };
const at = new Date('2026-12-01T10:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
  deletePatient.mockResolvedValue(true);
  completePatient.mockImplementation((row: object) => Promise.resolve({ ...row, completed: true }));
  query.mockImplementation((text: string) =>
    Promise.resolve({
      rows: /COUNT\(\*\)/i.test(text)
        ? [{ total: 1, overall: 1 }]
        : [{ id: 'p2', name: 'Second Patient', status: 'ACTIVE', created_at: at, updated_at: at }],
    }),
  );
});

describe('Patients: a delete', () => {
  it('answers 204 when no list view is sent', async () => {
    const res = respond();
    await PatientsController.delete(request(), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(204);
    expect(res.json).not.toHaveBeenCalled();
  });

  it('answers with the page the table shows now, its rows completed', async () => {
    const res = respond();
    await PatientsController.delete(request(view), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0]![0] as { list: { data: object[]; meta: { total: number } } };
    expect(body.list.data).toEqual([expect.objectContaining({ id: 'p2', completed: true })]);
    expect(body.list.meta).toMatchObject({ total: 1 });
  });

  it('answers 204 when the page cannot be read', async () => {
    query.mockRejectedValue(new Error('db down'));
    const res = respond();
    await PatientsController.delete(request(view), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(204);
  });
});
