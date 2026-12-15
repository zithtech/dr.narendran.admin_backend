import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/modules/attendance/attendance.repository.js', () => ({
  DEFAULT_TENANT_ID: 'tenant',
  getAdminAttendanceRecords: vi.fn(),
  getAdminDashboardStats: vi.fn(),
}));

import { getAdminDashboardSummary } from '@/modules/attendance/attendance.controller.js';
import * as repository from '@/modules/attendance/attendance.repository.js';
import { getAllAdminRecords } from '@/modules/attendance/attendance.service.js';

const records = vi.mocked(repository.getAdminAttendanceRecords);
const stats = vi.mocked(repository.getAdminDashboardStats);

const summaryFor = async (query: Record<string, string>) => {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  await getAdminDashboardSummary({ user: { id: 'u' }, query } as never, res as never);
  return stats.mock.calls.at(-1);
};

describe('attendance over a date range', () => {
  beforeEach(() => vi.clearAllMocks());

  it('exports every record of a long range, past the first 1000', async () => {
    const rows = Array.from({ length: 2300 }, (_, i) => ({ id: `r${i}` }));
    records.mockImplementation(({ page = 1, limit = 20 }) =>
      Promise.resolve({
        records: rows.slice((page - 1) * limit, page * limit) as never,
        total: rows.length,
      })
    );
    const all = await getAllAdminRecords({ startDate: '2026-01-01', endDate: '2026-12-15' });
    expect(all).toHaveLength(2300);
    expect(new Set(all.map((r) => r.id)).size).toBe(2300);
    expect(records).toHaveBeenCalledTimes(3);
    expect(records.mock.calls[2]?.[0]).toMatchObject({
      startDate: '2026-01-01',
      endDate: '2026-12-15',
      page: 3,
    });
  });

  it('sums the summary over the range, and still accepts one day', async () => {
    expect(await summaryFor({ startDate: '2026-12-01', endDate: '2026-12-15' })).toEqual([
      '2026-12-01',
      'tenant',
      '2026-12-15',
    ]);
    expect(await summaryFor({ date: '2026-12-15' })).toEqual([
      '2026-12-15',
      'tenant',
      '2026-12-15',
    ]);
  });
});
