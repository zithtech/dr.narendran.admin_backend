import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { listRecords, countRecords, updateMedicalRecord, deleteMedicalRecord, query } = vi.hoisted(
  () => ({
    listRecords: vi.fn(),
    countRecords: vi.fn(),
    updateMedicalRecord: vi.fn(),
    deleteMedicalRecord: vi.fn(),
    query: vi.fn(),
  }),
);
vi.mock('@/modules/medical_records/medicalRecords.service.js', () => ({
  medicalRecordsService: { listRecords, countRecords, updateMedicalRecord, deleteMedicalRecord },
}));
vi.mock('@/db/pool.js', () => ({ pool: { query } }));

import { MedicalRecordsController } from '@/modules/medical_records/medicalRecords.controller.js';
import { medicalRecordsRepository } from '@/modules/medical_records/medicalRecords.repository.js';

const controller = new MedicalRecordsController();
const id = '3f2b6c1e-8a4d-4f7a-9b2c-1d5e6f7a8b9c';
const days = {
  monthFrom: '2026-12-01',
  monthTo: '2026-12-31',
  lastFrom: '2026-11-01',
  lastTo: '2026-11-30',
};
const view = { with: 'list', page: '1', limit: '25', type: 'EXTERNAL', ...days };
const request = (q: Record<string, string> = {}) =>
  ({ query: q, params: { id }, body: { testName: 'CT scan' } }) as unknown as Request;
function respond() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}
const answer = (res: ReturnType<typeof respond>) =>
  res.json.mock.calls[0]?.[0] as Record<string, unknown>;
const page = { records: [{ id }], pagination: { page: 1, limit: 25, total: 1, totalPages: 1 } };
const counts = { total: 17, prescribed: 12, admin: 4, doctor: 1, lab: 11, patient: 1, month: 11, lastMonth: 4 };

beforeEach(() => {
  vi.clearAllMocks();
  updateMedicalRecord.mockResolvedValue({ id, testName: 'CT scan' });
  deleteMedicalRecord.mockResolvedValue(undefined);
  listRecords.mockResolvedValue(page);
  countRecords.mockResolvedValue(counts);
});

describe('Medical records: after a change', () => {
  it('answers with the record alone when the list did not ask', async () => {
    const res = respond();
    await controller.updateMedicalRecord(request(), res as unknown as Response);
    expect(answer(res)).toEqual({ id, testName: 'CT scan' });
    expect(listRecords).not.toHaveBeenCalled();
  });

  it('adds the page of the view sent and the figures to an edit', async () => {
    const res = respond();
    await controller.updateMedicalRecord(request(view), res as unknown as Response);
    expect(answer(res)).toEqual({ id, testName: 'CT scan', list: page, counts });
    expect(listRecords).toHaveBeenCalledWith(
      expect.objectContaining({ page: 1, limit: 25, type: 'EXTERNAL' }),
    );
    expect(countRecords).toHaveBeenCalledWith(days);
  });

  it('adds them to a delete', async () => {
    const res = respond();
    await controller.deleteMedicalRecord(request(view), res as unknown as Response);
    expect(answer(res)).toMatchObject({ success: true, list: page, counts });
  });

  it('still answers when the list cannot be read', async () => {
    countRecords.mockRejectedValue(new Error('db down'));
    const res = respond();
    await controller.deleteMedicalRecord(request(view), res as unknown as Response);
    expect(answer(res)).toEqual({ success: true, message: 'Medical record deleted successfully' });
  });

  it('gives every figure in one request', async () => {
    const res = respond();
    await controller.countRecords(request(days), res as unknown as Response);
    expect(answer(res)).toEqual(counts);
  });
});

describe('Medical records: the figures', () => {
  it('counts each figure in one query, with the month days as parameters', async () => {
    query.mockResolvedValue({ rows: [counts] });
    await expect(medicalRecordsRepository.countRecords(days)).resolves.toEqual(counts);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]![1]).toEqual(['2026-12-01', '2026-12-31', '2026-11-01', '2026-11-30']);
  });
});
