import { describe, expect, it } from 'vitest';

import { buildAttendanceCsv } from '@/modules/attendance/attendance.controller.js';

describe('Attendance CSV Excel Compatibility', () => {
  it('formats Date, Check In, and Check Out as Excel text cells to prevent ### rendering in narrow columns', () => {
    const csv = buildAttendanceCsv([
      {
        date: '2026-12-03',
        user_name: 'Dr. Narendran',
        user_role: 'DOCTOR',
        department: 'Oncology',
        shift: { name: 'Morning Shift' },
        check_in_time: '2026-12-03T04:00:00.000Z', // 09:30 AM IST
        check_out_time: '2026-12-03T12:45:00.000Z', // 06:15 PM IST
        total_working_minutes: 525,
        status: 'PRESENT',
        check_in_method: 'WEB_PORTAL',
      },
    ]);

    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('"=""2026-12-03"""');
    expect(csv).toContain('"=""09:30 AM"""');
    expect(csv).toContain('"=""06:15 PM"""');
    expect(csv).toContain('"8h 45m"');
  });

  it('handles missing timestamps and Date objects gracefully', () => {
    const csv = buildAttendanceCsv([
      {
        date: new Date('2026-12-03T00:00:00.000Z'),
        user_name: 'Alice "Admin"',
        user_role: 'ADMIN',
        department: 'Administration',
        shift: null,
        check_in_time: null,
        check_out_time: null,
        total_working_minutes: null,
        status: 'ABSENT',
        check_in_method: 'MANUAL_ADMIN',
      },
    ]);

    expect(csv).toContain('"=""2026-12-03"""');
    expect(csv).toContain('"Alice ""Admin"""');
    expect(csv).toContain('"General",-,');
    expect(csv).toContain('"0h 0m"');
  });
});

