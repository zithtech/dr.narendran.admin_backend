import { describe, expect, it, vi } from 'vitest';

vi.mock('@/db/pool.js', () => ({ pool: { query: vi.fn(), connect: vi.fn() } }));

import {
  dayOfWeek,
  resolveFromAssignments,
  shiftTiming,
} from '@/modules/shifts/shifts.resolver.js';
import type { Shift, ShiftAssignment } from '@/modules/shifts/shifts.types.js';

const shift = (id: string, start: string, end: string, extra: Partial<Shift> = {}): Shift => ({
  id,
  tenant_id: 't1',
  hospital_id: null,
  branch_id: null,
  name: id,
  code: id.toUpperCase(),
  shift_type: 'CUSTOM',
  description: null,
  start_time: start,
  end_time: end,
  break_minutes: 0,
  grace_period_minutes: 15,
  applicable_roles: null,
  department: null,
  color_code: '#2563eb',
  is_active: true,
  ...extra,
});

const SHIFTS = new Map<string, Shift>([
  ['morning', shift('morning', '07:00:00', '15:00:00')],
  ['evening', shift('evening', '15:00:00', '23:00:00')],
  ['night', shift('night', '21:30:00', '07:30:00', { break_minutes: 30 })],
  ['retired', shift('retired', '09:00:00', '17:00:00', { is_active: false })],
]);

let seq = 0;
const a = (fields: Partial<ShiftAssignment>): ShiftAssignment => ({
  id: `a${++seq}`,
  tenant_id: 't1',
  user_id: 'u1',
  shift_id: null,
  user_type: 'STAFF',
  user_role: 'Senior Nurse',
  assignment_type: null,
  day_of_week: null,
  specific_date: null,
  effective_from: '2026-12-01',
  effective_to: null,
  is_week_off: false,
  rotation_pattern: null,
  batch_id: null,
  status: 'ACTIVE',
  approval_status: 'APPROVED',
  notes: null,
  assigned_by: null,
  cancelled_by: null,
  cancelled_at: null,
  cancel_reason: null,
  created_at: `2026-12-01T00:00:${String(seq).padStart(2, '0')}Z`,
  ...fields,
});

const resolve = (list: ShiftAssignment[], date: string) => resolveFromAssignments(list, SHIFTS, date);

describe('shift timing', () => {
  it('calculates working hours, including overnight shifts and breaks', () => {
    expect(shiftTiming('09:00', '17:00')).toEqual({ crossesMidnight: false, durationMinutes: 480, workingMinutes: 480 });
    expect(shiftTiming('21:30', '07:30', 30)).toEqual({ crossesMidnight: true, durationMinutes: 600, workingMinutes: 570 });
  });

  it('knows the weekday of a date regardless of server time zone', () => {
    expect(dayOfWeek('2026-12-07')).toBe(1); // Monday
    expect(dayOfWeek('2026-12-13')).toBe(0); // Sunday
  });
});

describe('centralized shift resolution', () => {
  it('returns Unassigned when nothing is assigned (no default shift)', () => {
    const r = resolve([], '2026-12-07');
    expect(r.status).toBe('UNASSIGNED');
    expect(r.shift).toBeNull();
  });

  it('weekly plan: different shift per weekday and a weekly off', () => {
    const plan = [
      a({ assignment_type: 'WEEKLY', day_of_week: 1, shift_id: 'morning' }),
      a({ assignment_type: 'WEEKLY', day_of_week: 2, shift_id: 'evening' }),
      a({ assignment_type: 'WEEKLY', day_of_week: 4, shift_id: 'night' }),
      a({ assignment_type: 'WEEKLY', day_of_week: 0, is_week_off: true }),
    ];
    expect(resolve(plan, '2026-12-07').shift?.id).toBe('morning'); // Mon
    expect(resolve(plan, '2026-12-08').shift?.id).toBe('evening'); // Tue
    expect(resolve(plan, '2026-12-10').shift?.crosses_midnight).toBe(true); // Thu night
    expect(resolve(plan, '2026-12-13').status).toBe('WEEK_OFF'); // Sun
    expect(resolve(plan, '2026-12-09').status).toBe('UNASSIGNED'); // Wed not planned
  });

  it('applies the priority order: date > exception > monthly/range > weekly > rotation', () => {
    const rotation = a({
      assignment_type: 'ROTATIONAL',
      rotation_pattern: { anchor: '2026-12-01', steps: [{ shift_id: 'night', days: 7 }] },
    });
    const weekly = a({ assignment_type: 'WEEKLY', day_of_week: 1, shift_id: 'evening' });
    const range = a({ assignment_type: 'DATE_RANGE', effective_from: '2026-12-07', effective_to: '2026-12-31', shift_id: 'morning' });
    const exception = a({ assignment_type: 'EXCEPTION', specific_date: '2026-12-07', effective_from: '2026-12-07', is_week_off: true });
    const daily = a({ assignment_type: 'DAILY', specific_date: '2026-12-07', effective_from: '2026-12-07', shift_id: 'night' });
    const day = '2026-12-07';
    expect(resolve([rotation], day).source).toBe('ROTATIONAL');
    expect(resolve([rotation, weekly], day).source).toBe('WEEKLY');
    expect(resolve([rotation, weekly, range], day).source).toBe('DATE_RANGE');
    expect(resolve([rotation, weekly, range, exception], day)).toMatchObject({ source: 'EXCEPTION', status: 'WEEK_OFF' });
    expect(resolve([rotation, weekly, range, exception, daily], day)).toMatchObject({ source: 'DAILY', status: 'ASSIGNED' });
  });

  it('ignores exceptions that are not approved', () => {
    const weekly = a({ assignment_type: 'WEEKLY', day_of_week: 1, shift_id: 'evening' });
    const pending = a({ assignment_type: 'EXCEPTION', specific_date: '2026-12-07', approval_status: 'PENDING', is_week_off: true });
    expect(resolve([weekly, pending], '2026-12-07').shift?.id).toBe('evening');
  });

  it('rotation: 2 morning, 2 evening, 2 night, 1 off, repeating', () => {
    const rot = a({
      assignment_type: 'ROTATIONAL',
      effective_from: '2026-12-01',
      rotation_pattern: {
        anchor: '2026-12-01',
        steps: [
          { shift_id: 'morning', days: 2 },
          { shift_id: 'evening', days: 2 },
          { shift_id: 'night', days: 2 },
          { shift_id: null, days: 1 },
        ],
      },
    });
    const seen = ['01', '02', '03', '04', '05', '06', '07', '08', '09'].map((d) => {
      const r = resolve([rot], `2026-12-${d}`);
      return r.status === 'WEEK_OFF' ? 'off' : r.shift?.id;
    });
    expect(seen).toEqual(['morning', 'morning', 'evening', 'evening', 'night', 'night', 'off', 'morning', 'morning']);
    expect(resolve([rot], '2026-11-30').status).toBe('UNASSIGNED'); // before it starts
  });

  it('monthly: whole month and per-date entries', () => {
    const whole = a({ assignment_type: 'MONTHLY', effective_from: '2026-12-01', effective_to: '2026-12-31', shift_id: 'morning' });
    expect(resolve([whole], '2026-12-31').shift?.id).toBe('morning');
    expect(resolve([whole], '2027-01-01').status).toBe('UNASSIGNED');
    const perDate = a({ assignment_type: 'MONTHLY', specific_date: '2026-12-15', effective_from: '2026-12-15', shift_id: 'night' });
    expect(resolve([perDate], '2026-12-15').shift?.id).toBe('night');
    expect(resolve([perDate], '2026-12-16').status).toBe('UNASSIGNED');
  });

  it('date range without an end date is ongoing', () => {
    const range = a({ assignment_type: 'DATE_RANGE', effective_from: '2026-12-01', shift_id: 'evening' });
    expect(resolve([range], '2027-06-30').shift?.id).toBe('evening');
  });

  it('skips a deactivated shift and cancelled assignments', () => {
    const weekly = a({ assignment_type: 'WEEKLY', day_of_week: 1, shift_id: 'evening' });
    const retired = a({ assignment_type: 'DAILY', specific_date: '2026-12-07', shift_id: 'retired' });
    const cancelled = a({ assignment_type: 'DAILY', specific_date: '2026-12-07', shift_id: 'night', status: 'CANCELLED' });
    expect(resolve([weekly, retired, cancelled], '2026-12-07').shift?.id).toBe('evening');
  });

  it('reads legacy rows (no assignment type) by their shape', () => {
    const legacyWeekly = a({ day_of_week: 1, shift_id: 'evening' });
    const legacyDate = a({ specific_date: '2026-12-07', shift_id: 'night' });
    expect(resolve([legacyWeekly], '2026-12-07').source).toBe('WEEKLY');
    expect(resolve([legacyWeekly, legacyDate], '2026-12-07').source).toBe('DAILY');
  });

  it('flags conflicting assignments of the same priority and uses the newest', () => {
    const older = a({ assignment_type: 'DATE_RANGE', shift_id: 'morning', created_at: '2026-12-01T00:00:00Z' });
    const newer = a({ assignment_type: 'DATE_RANGE', shift_id: 'evening', created_at: '2026-12-02T00:00:00Z' });
    const r = resolve([older, newer], '2026-12-07');
    expect(r.conflict).toBe(true);
    expect(r.shift?.id).toBe('evening');
  });
});
