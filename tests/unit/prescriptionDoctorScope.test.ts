import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getPrescriptions, queryOne } = vi.hoisted(() => ({
  getPrescriptions: vi.fn(),
  queryOne: vi.fn(),
}));
vi.mock('@/db/query.js', async (original) => ({
  ...(await original<typeof import('@/db/query.js')>()),
  queryOne,
}));
vi.mock('@/modules/prescriptions/prescriptions.service.js', () => ({
  prescriptionsService: { getPrescriptions },
}));
vi.mock('@/modules/patient_timelines/patientTimelines.service.js', () => ({
  patientTimelinesService: {},
}));

import { PrescriptionsController } from '@/modules/prescriptions/prescriptions.controller.js';

const request = (user: object, query: Record<string, string> = {}) =>
  ({ user, query }) as unknown as Request;
const res = { json: vi.fn() } as unknown as Response;
const usedFilters = () => getPrescriptions.mock.calls[0]?.[0] as Record<string, unknown>;

const doctor = { id: 'account-1', role: 'doctor' };
const admin = { id: 'account-9', role: 'admin', rbacRole: 'ADMIN' };

beforeEach(() => {
  vi.clearAllMocks();
  getPrescriptions.mockResolvedValue([]);
  queryOne.mockResolvedValue({ id: 'doctor-1' });
});

describe('prescription lists for a signed-in doctor', () => {
  it('are always their own, even when another doctor is asked for', async () => {
    await PrescriptionsController.getAll(request(doctor, { doctor_id: 'doctor-2' }), res);
    expect(usedFilters()).toMatchObject({ doctor_id: 'doctor-1' });
  });

  it('are narrowed for staff accounts that hold a doctor role', async () => {
    await PrescriptionsController.getAll(
      request({ id: 'account-1', role: 'staff', rbacRole: 'Senior Doctor' }),
      res,
    );
    expect(usedFilters()).toMatchObject({ doctor_id: 'doctor-1' });
  });

  it('are narrowed in the history too', async () => {
    await PrescriptionsController.getHistory(request(doctor), res);
    expect(usedFilters()).toMatchObject({ doctor_id: 'doctor-1', tab: 'history' });
  });

  it('stay complete for an admin, who can still pick a doctor', async () => {
    await PrescriptionsController.getAll(request(admin), res);
    expect(usedFilters()['doctor_id']).toBeUndefined();
    getPrescriptions.mockClear();
    await PrescriptionsController.getAll(request(admin, { doctor_id: 'doctor-2' }), res);
    expect(usedFilters()).toMatchObject({ doctor_id: 'doctor-2' });
  });
});
