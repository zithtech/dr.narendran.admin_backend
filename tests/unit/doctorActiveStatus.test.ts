import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  calls: [] as { sql: string; params: unknown[] }[],
  rows: [] as Record<string, unknown>[],
}));

vi.mock('@/db/pool.js', () => {
  const query = vi.fn((sql: string, params: unknown[] = []) => {
    state.calls.push({ sql, params });
    return Promise.resolve({ rows: sql.includes('FROM doctors') ? state.rows : [] });
  });
  return { pool: { query, connect: () => Promise.resolve({ query, release: () => undefined }) } };
});

import { getSlotsForDoctor } from '../../src/modules/appointments/appointments.repository.js';
import { doctorsService, formatDoctorInfo } from '../../src/modules/doctors/doctors.service.js';
import { isActiveDoctorStatus } from '../../src/modules/doctors/doctorStatus.js';

const listQuery = () => state.calls.find((c) => c.sql.includes('FROM doctors d'))?.sql ?? '';

describe('A doctor is active by status alone', () => {
  beforeEach(() => {
    state.calls = [];
    state.rows = [];
  });

  it('reads the status, treating a missing one as active', () => {
    expect(['ACTIVE', 'active ', null, undefined, ''].map(isActiveDoctorStatus)).toEqual([true, true, true, true, true]);
    expect(isActiveDoctorStatus('INACTIVE')).toBe(false);
  });

  it('lists every ACTIVE doctor for the booking dropdown, whatever the legacy flag says', async () => {
    state.rows = [{ id: 'd-1', name: 'Asha', status: 'ACTIVE', is_active: false }];
    const doctors = await doctorsService.getAllDoctors({ status: 'ACTIVE' });
    expect(listQuery()).toContain("= 'ACTIVE'");
    expect(listQuery()).not.toContain('is_active');
    // Screens that still check is_active get the value that matches the status.
    expect(doctors[0]).toMatchObject({ status: 'ACTIVE', is_active: true });
  });

  it('reports an INACTIVE doctor as inactive even if the legacy flag is true', () => {
    expect(formatDoctorInfo({ id: 'd-2', name: 'Ravi', status: 'INACTIVE', is_active: true }).is_active).toBe(false);
  });

  it('blocks slots only for an INACTIVE doctor', async () => {
    const reason = async () => (await getSlotsForDoctor('d-1', '2026-12-14', 1))[0]?.blockedReason;
    state.rows = [{ status: 'INACTIVE', is_active: true }];
    expect(await reason()).toBe('Doctor is inactive');
    state.rows = [{ status: 'ACTIVE', is_active: false }];
    expect(await reason()).not.toBe('Doctor is inactive');
  });
});
