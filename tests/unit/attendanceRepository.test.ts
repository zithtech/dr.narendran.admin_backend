import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockPoolQuery, mockClientQuery, mockRelease, mockConnect } = vi.hoisted(() => {
  const clientQuery = vi.fn().mockResolvedValue({ rows: [{ count: '1' }] });
  const release = vi.fn();
  return {
    mockPoolQuery: vi.fn(),
    mockClientQuery: clientQuery,
    mockRelease: release,
    mockConnect: vi.fn().mockResolvedValue({
      query: clientQuery,
      release,
    }),
  };
});

vi.mock('@/db/pool.js', () => ({
  pool: {
    query: mockPoolQuery,
    connect: mockConnect,
  },
}));

import {
  assignUserShift,
  createRegularizationRequest,
  createShift,
  DEFAULT_TENANT_ID,
  upsertAttendanceRecord,
} from '@/modules/attendance/attendance.repository.js';

describe('attendance.repository UUID casting for tenant_id', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClientQuery.mockResolvedValue({ rows: [{ count: '1' }] });
  });

  it('casts $1 and DEFAULT_TENANT_ID to ::uuid in upsertAttendanceRecord', async () => {
    const fakeRecord = { id: 'rec-1', tenant_id: DEFAULT_TENANT_ID };
    mockPoolQuery.mockResolvedValueOnce({ rows: [fakeRecord] });

    const result = await upsertAttendanceRecord({
      userId: '11111111-1111-4111-8111-111111111111',
      date: '2026-12-03',
      status: 'PRESENT',
      is_manual_entry: true,
      manual_reason: 'Forgot punch',
    });

    expect(result).toEqual(fakeRecord);
    const sql = mockPoolQuery.mock.calls[0]?.[0] as string;
    expect(sql).toContain(`COALESCE($1::uuid, '${DEFAULT_TENANT_ID}'::uuid)`);
  });

  it('casts $1 and DEFAULT_TENANT_ID to ::uuid in createShift, assignUserShift, and createRegularizationRequest', async () => {
    mockPoolQuery.mockResolvedValue({ rows: [{ id: 'row-1' }] });

    await createShift({
      name: 'Morning',
      code: 'MORN',
      start_time: '09:00:00',
      end_time: '17:00:00',
    });
    expect(mockPoolQuery.mock.calls[0]?.[0]).toContain(
      `COALESCE($1::uuid, '${DEFAULT_TENANT_ID}'::uuid)`,
    );

    await assignUserShift({
      userId: '11111111-1111-4111-8111-111111111111',
      shiftId: '22222222-2222-4222-8222-222222222222',
      userType: 'STAFF',
      effectiveFrom: '2026-12-03',
    });
    expect(mockPoolQuery.mock.calls[1]?.[0]).toContain(
      `COALESCE($1::uuid, '${DEFAULT_TENANT_ID}'::uuid)`,
    );

    await createRegularizationRequest({
      userId: '11111111-1111-4111-8111-111111111111',
      date: '2026-12-03',
      requestType: 'MISSED_CHECK_IN',
      reason: 'System down',
    });
    expect(mockPoolQuery.mock.calls[2]?.[0]).toContain(
      `COALESCE($1::uuid, '${DEFAULT_TENANT_ID}'::uuid)`,
    );
  });
});

