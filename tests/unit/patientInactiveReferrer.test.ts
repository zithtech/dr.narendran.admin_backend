import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  doctor: null as null | { id: string; user_account_id: string | null; status: string | null; is_active: boolean | null },
  patient: null as null | { referred_by: string | null; referral_doctor_id: string | null },
  updated: false,
}));

const client = vi.hoisted(() => ({
  query: vi.fn(),
  release: vi.fn(),
}));

vi.mock('@/db/pool.js', () => ({
  pool: { connect: vi.fn(async () => client), query: vi.fn(async () => ({ rows: [] })) },
}));
vi.mock('@/modules/s3/s3.service.js', () => ({ s3Service: {} }));

import { patientsService } from '@/modules/patients/patients.service.js';

const INACTIVE_DOC = { id: 'doc-1', user_account_id: 'ua-1', status: 'INACTIVE', is_active: false };

function baseInput(referralDoctorId: string) {
  return {
    id: 'patient-1',
    name: 'Test Patient',
    phone: '',
    referred_by: 'DOCTOR',
    referral_doctor_id: referralDoctorId,
  } as unknown as Parameters<typeof patientsService.updatePatient>[0];
}

describe('updatePatient referrer activity check', () => {
  beforeEach(() => {
    state.updated = false;
    state.doctor = INACTIVE_DOC;
    state.patient = null;
    client.query.mockReset();
    client.query.mockImplementation(async (sql: string) => {
      if (/FROM doctors WHERE id = \$1 OR user_account_id/.test(sql)) {
        return { rows: state.doctor ? [state.doctor] : [] };
      }
      if (/SELECT referred_by, referral_doctor_id FROM patients/.test(sql)) {
        return { rows: state.patient ? [state.patient] : [] };
      }
      if (/^\s*UPDATE patients/.test(sql)) {
        state.updated = true;
        return { rows: [{ id: 'patient-1' }] };
      }
      return { rows: [] };
    });
  });

  it('allows an unrelated edit when the existing referrer has become inactive', async () => {
    state.patient = { referred_by: 'DOCTOR', referral_doctor_id: 'doc-1' };
    await expect(patientsService.updatePatient(baseInput('doc-1'))).resolves.toBeDefined();
    expect(state.updated).toBe(true);
  });

  it('matches the stored referrer by the doctor user account id as well', async () => {
    state.patient = { referred_by: 'DOCTOR', referral_doctor_id: 'ua-1' };
    await expect(patientsService.updatePatient(baseInput('doc-1'))).resolves.toBeDefined();
    expect(state.updated).toBe(true);
  });

  it('rejects changing the referrer to an inactive doctor', async () => {
    state.patient = { referred_by: 'DOCTOR', referral_doctor_id: 'doc-2' };
    await expect(patientsService.updatePatient(baseInput('doc-1'))).rejects.toThrow(/inactive/i);
    expect(state.updated).toBe(false);
  });

  it('rejects assigning an inactive doctor when the patient had no referrer', async () => {
    state.patient = { referred_by: null, referral_doctor_id: null };
    await expect(patientsService.updatePatient(baseInput('doc-1'))).rejects.toThrow(/inactive/i);
    expect(state.updated).toBe(false);
  });

  it('rejects when the stored referral id belonged to an alliance doctor', async () => {
    state.patient = { referred_by: 'ALLIANCE', referral_doctor_id: 'doc-1' };
    await expect(patientsService.updatePatient(baseInput('doc-1'))).rejects.toThrow(/inactive/i);
  });

  it('allows assigning an active doctor without looking at the stored referrer', async () => {
    state.doctor = { ...INACTIVE_DOC, status: 'ACTIVE', is_active: true };
    await expect(patientsService.updatePatient(baseInput('doc-1'))).resolves.toBeDefined();
    expect(client.query.mock.calls.some(([sql]) => /SELECT referred_by, referral_doctor_id/.test(String(sql)))).toBe(false);
  });
});
