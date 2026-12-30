import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { updatePrescription, completePrescriptions, runPagedRowChange, queryOne } = vi.hoisted(
  () => ({
    updatePrescription: vi.fn(),
    completePrescriptions: vi.fn(),
    runPagedRowChange: vi.fn(),
    queryOne: vi.fn(),
  }),
);
vi.mock('@/db/query.js', async (original) => ({
  ...(await original<object>()),
  queryOne,
}));
vi.mock('@/shared/index.js', async (original) => ({
  ...(await original<object>()),
  runPagedRowChange,
}));
vi.mock('@/modules/prescriptions/prescriptions.service.js', () => ({
  prescriptionsService: { updatePrescription, completePrescriptions },
}));
vi.mock('@/modules/patient_timelines/patientTimelines.service.js', () => ({
  patientTimelinesService: {},
}));

import { PrescriptionsController } from '@/modules/prescriptions/prescriptions.controller.js';

const admin = { id: 'account-9', role: 'admin', rbacRole: 'ADMIN' };
const doctor = { id: 'account-1', role: 'doctor' };
const saved = { id: 'rx1', diagnosis: 'Viral Fever' };
const listRow = { id: 'rx1', patient_name: 'Ravi' };
const meta = { total: 76, overall: 76, facets: {}, stats: { active: 76 } };

const request = (user: object, query: Record<string, string> = {}) =>
  ({ user, query, params: { id: 'rx1' }, body: { diagnosis: 'Viral Fever' } }) as unknown as Request;
function respond() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}
const answer = (res: ReturnType<typeof respond>) => res.json.mock.calls[0]?.[0] as Record<string, unknown>;
const view = { paged: 'true', page: '2', limit: '25', tab: 'ACTIVE' };

beforeEach(() => {
  vi.clearAllMocks();
  updatePrescription.mockResolvedValue(saved);
  runPagedRowChange.mockResolvedValue({ row: listRow, meta });
  completePrescriptions.mockImplementation((_db, rows: object[]) =>
    Promise.resolve(rows.map((r) => ({ ...r, medicines: [], lab_tests: [] }))),
  );
  queryOne.mockResolvedValue({ id: 'doctor-1' });
});

describe('editing a prescription from the Prescriptions table', () => {
  it('answers with the prescription alone when no list view is sent', async () => {
    const res = respond();
    await PrescriptionsController.update(request(admin), res as unknown as Response);
    expect(answer(res)).toEqual({ status: 'success', data: saved });
    expect(runPagedRowChange).not.toHaveBeenCalled();
  });

  it("adds the table's row, completed with its medicines, and the view's figures", async () => {
    const res = respond();
    await PrescriptionsController.update(request(admin, view), res as unknown as Response);

    expect(answer(res)).toEqual({
      status: 'success',
      data: saved,
      list: { row: { ...listRow, medicines: [], lab_tests: [] }, meta },
    });
    const [spec, query, id] = runPagedRowChange.mock.calls[0] as [
      { params: unknown[] },
      Record<string, unknown>,
      string,
    ];
    expect(id).toBe('rx1');
    expect(query).toMatchObject({ page: 2, limit: 25, tab: 'ACTIVE' });
    expect(spec.params[0]).toBeNull();
  });

  it('says the row left the view when it no longer matches', async () => {
    runPagedRowChange.mockResolvedValue({ row: null, meta });
    const res = respond();
    await PrescriptionsController.update(request(admin, view), res as unknown as Response);
    expect(answer(res)['list']).toEqual({ row: null, meta });
    expect(completePrescriptions).not.toHaveBeenCalled();
  });

  it("works the row out in a doctor's own list, whatever doctor was asked for", async () => {
    const res = respond();
    await PrescriptionsController.update(
      request(doctor, { ...view, doctor_id: 'doctor-2' }),
      res as unknown as Response,
    );
    const [spec] = runPagedRowChange.mock.calls[0] as [{ params: unknown[] }];
    expect(spec.params[0]).toBe('doctor-1');
  });

  it('still answers with the saved prescription when the figures cannot be worked out', async () => {
    runPagedRowChange.mockRejectedValue(new Error('db down'));
    const res = respond();
    await PrescriptionsController.update(request(admin, view), res as unknown as Response);
    expect(answer(res)).toEqual({ status: 'success', data: saved });
  });
});
