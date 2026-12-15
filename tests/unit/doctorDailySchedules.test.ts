import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ doctorSql: '' }));

vi.mock('@/db/pool.js', () => ({
  pool: {
    query: vi.fn(async (sql: string) => {
      if (/FROM doctors d/.test(sql)) {
        calls.doctorSql = sql;
        return {
          rows: [{ id: 'd-1', userAccountId: 'u-1', name: 'Active One', specialization: 'General' }],
        };
      }
      if (/FROM appointments a/.test(sql)) {
        return {
          rows: [
            {
              id: 'a1',
              doctorId: 'd-1',
              patientId: 'p-1',
              patientName: 'Patient',
              patientPhone: '',
              scheduledStart: '2026-12-07T04:30:00.000Z',
              scheduledEnd: '2026-12-07T04:45:00.000Z',
              tokenNumber: '1',
              status: 'scheduled',
              createdAt: '2026-12-01T00:00:00.000Z',
            },
            {
              // Belongs to a doctor that the active-only query did not return.
              id: 'a2',
              doctorId: 'd-inactive',
              patientId: 'p-2',
              patientName: 'Patient 2',
              patientPhone: '',
              scheduledStart: '2026-12-07T05:00:00.000Z',
              scheduledEnd: '2026-12-07T05:15:00.000Z',
              tokenNumber: '2',
              status: 'scheduled',
              createdAt: '2026-12-01T00:00:00.000Z',
            },
          ],
        };
      }
      return { rows: [] };
    }),
  },
}));

import { getDoctorDailySchedules } from '@/modules/appointments/appointments.repository.js';

describe("getDoctorDailySchedules (Today's Schedule) - active doctors only", () => {
  beforeEach(() => {
    calls.doctorSql = '';
  });

  it('queries doctors by ACTIVE status only, ignoring the legacy is_active flag', async () => {
    await getDoctorDailySchedules({ date: '2026-12-07' });
    expect(calls.doctorSql).toContain("UPPER(d.status) = 'ACTIVE'");
    expect(calls.doctorSql).not.toContain('is_active');
  });

  it('keeps the active-only rule when a doctor filter is applied', async () => {
    await getDoctorDailySchedules({ date: '2026-12-07', doctorId: 'd-1' });
    expect(calls.doctorSql).toContain("UPPER(d.status) = 'ACTIVE'");
    expect(calls.doctorSql).not.toContain('is_active');
  });

  it('does not list a doctor, or count appointments, outside the active doctors', async () => {
    const r = await getDoctorDailySchedules({ date: '2026-12-07' });
    expect(r.doctors.map((d) => d.name)).toEqual(['Dr. Active One']);
    expect(r.doctors[0]?.appointments.map((a) => a.id)).toEqual(['a1']);
    expect(r.totalAppointments).toBe(1);
  });
});
