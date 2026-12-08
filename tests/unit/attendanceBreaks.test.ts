import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockQuery } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
}));

vi.mock('@/db/pool.js', () => ({
  pool: {
    query: mockQuery,
    connect: vi.fn().mockResolvedValue({
      query: vi.fn().mockResolvedValue({ rows: [{ count: '1' }] }),
      release: vi.fn(),
    }),
  },
}));

import { getUserAttendanceHistory, upsertAttendanceRecord } from '@/modules/attendance/attendance.repository.js';
import { calculatePunchDurations, getTodayStatus } from '@/modules/attendance/attendance.service.js';

describe('Attendance Break Recording & History Punches', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('records short (<1 min) and multi-minute breaks accurately across resume cycles', () => {
    const t0 = Date.parse('2026-12-03T08:30:00.000Z');
    const b1Start = Date.parse('2026-12-03T09:00:00.000Z');
    const b1End = Date.parse('2026-12-03T09:00:25.000Z'); // 25s break
    const b2Start = Date.parse('2026-12-03T10:00:00.000Z');
    const b2End = Date.parse('2026-12-03T10:15:00.000Z'); // 15m break
    const now = Date.parse('2026-12-03T11:00:00.000Z');

    const singleShortBreak = calculatePunchDurations(
      [
        { punch_type: 'IN', punched_at: new Date(t0).toISOString() },
        { punch_type: 'BREAK_START', punched_at: new Date(b1Start).toISOString() },
        { punch_type: 'BREAK_END', punched_at: new Date(b1End).toISOString() },
      ] as any,
      b1End + 60_000,
    );
    expect(singleShortBreak.completedBreakMs).toBe(25_000);
    expect(singleShortBreak.completedBreakMinutes).toBe(1);

    const multipleBreaks = calculatePunchDurations(
      [
        { punch_type: 'IN', punched_at: new Date(t0).toISOString() },
        { punch_type: 'BREAK_START', punched_at: new Date(b1Start).toISOString() },
        { punch_type: 'BREAK_END', punched_at: new Date(b1End).toISOString() },
        { punch_type: 'BREAK_START', punched_at: new Date(b2Start).toISOString() },
        { punch_type: 'BREAK_END', punched_at: new Date(b2End).toISOString() },
      ] as any,
      now,
    );
    expect(multipleBreaks.completedBreakMs).toBe(25_000 + 15 * 60_000);
    expect(multipleBreaks.completedBreakMinutes).toBe(15);
    // Work time = 30m + 59m35s + 45m = 134m
    expect(multipleBreaks.liveWorkingMinutes).toBe(134);
  });

  it('preserves total_break_minutes when upsertAttendanceRecord omits it during checkout', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'rec-1', total_break_minutes: 15 }] });

    await upsertAttendanceRecord({
      userId: '11111111-1111-4111-8111-111111111111',
      date: '2026-12-03',
      check_out_time: '2026-12-03T12:00:00.000Z',
      total_working_minutes: 200,
    });

    const [sql, params] = mockQuery.mock.calls[0]!;
    expect(sql).toContain('total_break_minutes = COALESCE($11::int, attendance_records.total_break_minutes)');
    expect(params[9]).toBe(200);
    expect(params[10]).toBeNull();
  });

  it('attaches punches in getUserAttendanceHistory so break sessions appear in My Attendance Records', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'rec-1',
            user_id: 'u-1',
            date: new Date('2026-12-03T00:00:00.000Z'),
            total_break_minutes: 10,
            total_working_minutes: 120,
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'p-1',
            attendance_record_id: 'rec-1',
            punch_type: 'IN',
            punched_at: new Date('2026-12-03T08:00:00.000Z'),
          },
          {
            id: 'p-2',
            attendance_record_id: 'rec-1',
            punch_type: 'BREAK_START',
            punched_at: new Date('2026-12-03T09:00:00.000Z'),
          },
          {
            id: 'p-3',
            attendance_record_id: 'rec-1',
            punch_type: 'BREAK_END',
            punched_at: new Date('2026-12-03T09:10:00.000Z'),
          },
        ],
      });

    const history = await getUserAttendanceHistory('u-1', '2026-12-01', '2026-12-31');
    expect(history).toHaveLength(1);
    expect(history[0]?.date).toBe('2026-12-03');
    expect(history[0]?.punches).toHaveLength(3);
    expect(history[0]?.punches?.map((p: any) => p.punch_type)).toEqual([
      'IN',
      'BREAK_START',
      'BREAK_END',
    ]);
  });

  it('returns non-zero break minutes in getTodayStatus from punches after resuming', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM attendance_records')) {
        return {
          rows: [
            {
              id: 'rec-today',
              user_id: 'u-1',
              check_in_time: '2026-12-03T08:00:00.000Z',
              check_out_time: null,
              total_break_minutes: 0,
              total_working_minutes: 0,
            },
          ],
        };
      }
      if (sql.includes('FROM attendance_punches')) {
        return {
          rows: [
            { punch_type: 'IN', punched_at: '2026-12-03T08:00:00.000Z' },
            { punch_type: 'BREAK_START', punched_at: '2026-12-03T09:00:00.000Z' },
            { punch_type: 'BREAK_END', punched_at: '2026-12-03T09:12:00.000Z' },
          ],
        };
      }
      return { rows: [] };
    });

    const status = await getTodayStatus('u-1', 'ADMIN');
    expect(status.isCheckedIn).toBe(true);
    expect(status.isOnBreak).toBe(false);
    expect(status.record?.total_break_minutes).toBe(12);
  });
});
