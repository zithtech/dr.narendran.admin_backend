import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockQuery, clientQuery, release } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  clientQuery: vi.fn(),
  release: vi.fn(),
}));

vi.mock('@/db/pool.js', () => ({
  pool: {
    query: mockQuery,
    connect: vi.fn(async () => ({ query: clientQuery, release })),
  },
}));

import {
  AUTO_CHECKOUT_DEVICE,
  autoCloseAttendanceRecord,
  findStaleOpenRecords,
  lockAttendanceRecord,
  lockStaleOpenRecord,
  withUserAttendanceLock,
} from '@/modules/attendance/attendance.repository.js';

/** The close as the service runs it: inside the user's locked transaction. */
const close = () => withUserAttendanceLock('tenant-1', 'user-1', (db) => autoCloseAttendanceRecord(closeInput, db));

const closeInput = {
  recordId: 'rec-1',
  tenantId: 'tenant-1',
  checkOutAt: '2026-12-07T11:30:00.000Z',
  workingMinutes: 480,
  breakMinutes: 0,
  overtimeMinutes: 0,
  remark: 'auto',
};

describe('attendance auto check-out repository guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue({ rows: [] });
    clientQuery.mockResolvedValue({ rows: [] });
  });

  it('only selects past-day records that are checked in and not checked out', async () => {
    await findStaleOpenRecords('2026-12-09', 'user-1');
    const [sql, values] = mockQuery.mock.calls.at(-1)!;
    expect(sql).toContain('r.date < $1::date');
    expect(sql).toContain('r.check_in_time IS NOT NULL');
    expect(sql).toContain('r.check_out_time IS NULL');
    expect(sql).toContain('r.user_id::text = $3::text');
    expect(values).toEqual(['2026-12-09', 500, 'user-1']);
  });

  it('does not write an OUT punch when the record was already closed', async () => {
    clientQuery.mockImplementation(async (sql: string) =>
      /UPDATE attendance_records/.test(sql) ? { rows: [] } : { rows: [] });
    await expect(close()).resolves.toBeNull();
    const sqls = clientQuery.mock.calls.map(([s]) => String(s));
    expect(sqls.find((s) => /UPDATE attendance_records/.test(s))).toContain('check_out_time IS NULL');
    expect(sqls.some((s) => /INSERT INTO attendance_punches/.test(s))).toBe(false);
    expect(release).toHaveBeenCalled();
  });

  it('closes the record and writes one system OUT punch in one transaction', async () => {
    clientQuery.mockImplementation(async (sql: string) =>
      /UPDATE attendance_records/.test(sql) ? { rows: [{ id: 'rec-1' }] } : { rows: [] });
    await expect(close()).resolves.toEqual({ id: 'rec-1' });
    const calls = clientQuery.mock.calls.map(([s, v]) => [String(s), v] as const);
    expect(calls[0]?.[0]).toBe('BEGIN');
    const insert = calls.filter(([s]) => /INSERT INTO attendance_punches/.test(s));
    expect(insert).toHaveLength(1);
    expect(insert[0]?.[1]).toEqual(['tenant-1', 'rec-1', '2026-12-07T11:30:00.000Z', AUTO_CHECKOUT_DEVICE]);
    expect(calls[1]?.[0]).toContain('pg_advisory_xact_lock');
    expect(calls[1]?.[1]).toEqual(['tenant-1', 'user-1']);
    expect(calls.at(-1)?.[0]).toBe('COMMIT');
  });

  it('locks the record it re-reads, on the transaction connection', async () => {
    const before = mockQuery.mock.calls.length;
    await withUserAttendanceLock('tenant-1', 'user-1', async (db) => {
      await lockStaleOpenRecord('rec-1', db);
      await lockAttendanceRecord('user-1', '2026-12-07', 'tenant-1', db);
    });
    const reads = clientQuery.mock.calls.map(([s]) => String(s)).filter((s) => s.includes('FROM attendance_records r'));
    expect(reads).toHaveLength(2);
    for (const sql of reads) expect(sql).toContain('FOR UPDATE OF r');
    expect(reads[0]).toContain('r.check_out_time IS NULL');
    expect(mockQuery.mock.calls.length).toBe(before);
  });

  it('rolls back and releases the connection when the work fails', async () => {
    await expect(withUserAttendanceLock('tenant-1', 'user-1', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    const sqls = clientQuery.mock.calls.map(([s]) => String(s));
    expect(sqls.at(-1)).toBe('ROLLBACK');
    expect(sqls).not.toContain('COMMIT');
    expect(release).toHaveBeenCalled();
  });
});
