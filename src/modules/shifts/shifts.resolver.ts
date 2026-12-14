/**
 * The one place that decides which shift a user works on a date. Attendance
 * (check-in, check-out, today's status, history) and Shift Management (users,
 * calendar) all call this; no module keeps its own shift logic or defaults.
 */
import { pool } from '@/db/pool.js';
import { DEFAULT_TENANT_ID, ensureAttendanceTables } from '@/modules/attendance/attendance.repository.js';

import type {
  AssignmentType,
  ResolvedShift,
  RotationPattern,
  Shift,
  ShiftAssignment,
} from './shifts.types.js';

// ----------------------------------------------------
// Date helpers (calendar dates, no time zone involved)
// ----------------------------------------------------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidDateStr(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Days since 1970-01-01 for a YYYY-MM-DD date. */
export function dayNumber(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number) as [number, number, number];
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

export function dateFromDayNumber(n: number): string {
  return new Date(n * 86_400_000).toISOString().slice(0, 10);
}

export function addDays(dateStr: string, days: number): string {
  return dateFromDayNumber(dayNumber(dateStr) + days);
}

/** 0 = Sunday ... 6 = Saturday (the existing day_of_week convention). */
export function dayOfWeek(dateStr: string): number {
  return (dayNumber(dateStr) + 4) % 7; // 1970-01-01 was a Thursday
}

export function eachDate(from: string, to: string): string[] {
  const out: string[] = [];
  for (let n = dayNumber(from); n <= dayNumber(to); n++) out.push(dateFromDayNumber(n));
  return out;
}

const toDateStr = (v: unknown): string | null => {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return typeof v === 'string' ? v.slice(0, 10) : null;
};

// ----------------------------------------------------
// Shift timing
// ----------------------------------------------------

function minutesOf(time: string): number {
  const [h = 0, m = 0] = time.split(':').map(Number);
  return h * 60 + m;
}

/** Length of a shift; a shift whose end is not after its start runs past midnight. */
export function shiftTiming(start: string, end: string, breakMinutes = 0) {
  const s = minutesOf(start);
  const e = minutesOf(end);
  const crossesMidnight = e <= s;
  const duration = crossesMidnight ? e + 24 * 60 - s : e - s;
  return {
    crossesMidnight,
    durationMinutes: duration,
    workingMinutes: Math.max(0, duration - Math.max(0, breakMinutes || 0)),
  };
}

export function withTiming<T extends Shift>(shift: T): T {
  const t = shiftTiming(shift.start_time, shift.end_time, shift.break_minutes);
  return {
    ...shift,
    crosses_midnight: t.crossesMidnight,
    duration_minutes: t.durationMinutes,
    working_minutes: t.workingMinutes,
  };
}

// ----------------------------------------------------
// Priority and coverage
// ----------------------------------------------------

/** Lower wins. Specific date > approved exception > monthly/date range > weekly > rotational. */
export const ASSIGNMENT_PRIORITY: Record<AssignmentType, number> = {
  DAILY: 1,
  EXCEPTION: 2,
  MONTHLY: 3,
  DATE_RANGE: 3,
  WEEKLY: 4,
  ROTATIONAL: 5,
};

/** Rows created before assignment types existed are read by their shape. */
export function effectiveType(a: Pick<ShiftAssignment, 'assignment_type' | 'specific_date' | 'day_of_week'>): AssignmentType {
  if (a.assignment_type) return a.assignment_type;
  if (a.specific_date) return 'DAILY';
  if (a.day_of_week !== null && a.day_of_week !== undefined) return 'WEEKLY';
  return 'DATE_RANGE';
}

export function normalizeAssignment(row: Record<string, unknown>): ShiftAssignment {
  const pattern = row['rotation_pattern'];
  return {
    ...(row as unknown as ShiftAssignment),
    id: String(row['id']),
    user_id: String(row['user_id']),
    shift_id: typeof row['shift_id'] === 'string' ? row['shift_id'] : null,
    specific_date: toDateStr(row['specific_date']),
    effective_from: toDateStr(row['effective_from']) ?? '1970-01-01',
    effective_to: toDateStr(row['effective_to']),
    day_of_week: row['day_of_week'] == null ? null : Number(row['day_of_week']),
    is_week_off: Boolean(row['is_week_off']),
    rotation_pattern:
      typeof pattern === 'string' ? (JSON.parse(pattern) as RotationPattern) : ((pattern as RotationPattern | null) ?? null),
  };
}

/** Coverage window of an assignment as [first day, last day] (null = open-ended). */
export function coverageWindow(a: ShiftAssignment): [string, string | null] {
  if (a.specific_date) return [a.specific_date, a.specific_date];
  return [a.effective_from, a.effective_to];
}

/**
 * What this assignment says about `date`: not covered, a week off, or a shift.
 */
export function assignmentOutcome(
  a: ShiftAssignment,
  date: string
): { covered: false } | { covered: true; weekOff: boolean; shiftId: string | null } {
  if (a.status !== 'ACTIVE') return { covered: false };
  const type = effectiveType(a);
  if (type === 'EXCEPTION' && String(a.approval_status || 'APPROVED').toUpperCase() !== 'APPROVED') {
    return { covered: false };
  }
  const [from, to] = coverageWindow(a);
  if (date < from || (to !== null && date > to)) return { covered: false };

  if (type === 'WEEKLY' && a.day_of_week !== null && a.day_of_week !== dayOfWeek(date)) {
    return { covered: false };
  }

  if (type === 'ROTATIONAL') {
    const pattern = a.rotation_pattern;
    const steps = pattern?.steps?.filter((s) => s.days > 0) ?? [];
    const cycle = steps.reduce((sum, s) => sum + s.days, 0);
    if (!pattern || cycle === 0) return { covered: false };
    const offset = (((dayNumber(date) - dayNumber(pattern.anchor || a.effective_from)) % cycle) + cycle) % cycle;
    let acc = 0;
    for (const step of steps) {
      acc += step.days;
      if (offset < acc) {
        return step.shift_id
          ? { covered: true, weekOff: false, shiftId: step.shift_id }
          : { covered: true, weekOff: true, shiftId: null };
      }
    }
    return { covered: false };
  }

  if (a.is_week_off || !a.shift_id) return { covered: true, weekOff: true, shiftId: null };
  return { covered: true, weekOff: false, shiftId: a.shift_id };
}

/**
 * Resolves one user's shift for a date from their assignments. An assignment
 * pointing at a missing or deactivated shift is ignored, so the next rule (or
 * Unassigned) applies. Ties within the winning priority are a conflict; the
 * most recently created assignment is used.
 */
export function resolveFromAssignments(
  assignments: ShiftAssignment[],
  shiftsById: Map<string, Shift>,
  date: string
): ResolvedShift {
  interface Candidate { a: ShiftAssignment; weekOff: boolean; shift: Shift | null; priority: number }
  const candidates: Candidate[] = [];
  for (const a of assignments) {
    const outcome = assignmentOutcome(a, date);
    if (!outcome.covered) continue;
    let shift: Shift | null = null;
    if (!outcome.weekOff) {
      shift = outcome.shiftId ? shiftsById.get(outcome.shiftId) ?? null : null;
      if (!shift?.is_active) continue;
    }
    candidates.push({ a, weekOff: outcome.weekOff, shift, priority: ASSIGNMENT_PRIORITY[effectiveType(a)] });
  }

  if (candidates.length === 0) {
    return { date, status: 'UNASSIGNED', shift: null, assignment: null, source: null, conflict: false };
  }

  const best = Math.min(...candidates.map((c) => c.priority));
  const top = candidates
    .filter((c) => c.priority === best)
    .sort((x, y) => String(y.a.created_at).localeCompare(String(x.a.created_at)));
  const winner = top[0]!;
  const outcomeKey = (c: Candidate) => (c.weekOff ? 'OFF' : c.shift?.id ?? '');
  const conflict = new Set(top.map(outcomeKey)).size > 1;

  return {
    date,
    status: winner.weekOff ? 'WEEK_OFF' : 'ASSIGNED',
    shift: winner.shift ? withTiming(winner.shift) : null,
    assignment: winner.a,
    source: effectiveType(winner.a),
    conflict,
  };
}

// ----------------------------------------------------
// Database access (always scoped to one tenant)
// ----------------------------------------------------

export async function loadShifts(tenantId: string, ids?: string[]): Promise<Map<string, Shift>> {
  await ensureAttendanceTables();
  const { rows } = await pool.query<Shift>(
    `SELECT * FROM attendance_shifts
     WHERE tenant_id::text = $1 AND ($2::text[] IS NULL OR id::text = ANY($2::text[]))`,
    [tenantId, ids && ids.length > 0 ? ids : null]
  );
  return new Map(rows.map((s) => [String(s.id), { ...s, id: String(s.id) }]));
}

/** Active assignments that can touch any day in [from, to]. */
export async function loadActiveAssignments(
  tenantId: string,
  userIds: string[] | null,
  from: string,
  to: string
): Promise<ShiftAssignment[]> {
  await ensureAttendanceTables();
  const { rows } = await pool.query(
    `SELECT * FROM user_shift_assignments
     WHERE tenant_id::text = $1
       AND status = 'ACTIVE'
       AND ($2::text[] IS NULL OR user_id::text = ANY($2::text[]))
       AND (
         (specific_date IS NOT NULL AND specific_date BETWEEN $3::date AND $4::date)
         OR (specific_date IS NULL AND effective_from <= $4::date AND (effective_to IS NULL OR effective_to >= $3::date))
       )`,
    [tenantId, userIds, from, to]
  );
  return rows.map((r) => normalizeAssignment(r as Record<string, unknown>));
}

/** Resolved shift of every requested user for every date in [from, to]. */
export async function resolveShiftsForUsers(
  userIds: string[] | null,
  from: string,
  to: string,
  tenantId: string = DEFAULT_TENANT_ID
): Promise<Map<string, Map<string, ResolvedShift>>> {
  const assignments = await loadActiveAssignments(tenantId, userIds, from, to);
  const shiftIds = new Set<string>();
  for (const a of assignments) {
    if (a.shift_id) shiftIds.add(a.shift_id);
    for (const s of a.rotation_pattern?.steps ?? []) if (s.shift_id) shiftIds.add(s.shift_id);
  }
  const shifts = shiftIds.size > 0 ? await loadShifts(tenantId, [...shiftIds]) : new Map<string, Shift>();

  const byUser = new Map<string, ShiftAssignment[]>();
  for (const a of assignments) {
    const list = byUser.get(a.user_id) ?? [];
    list.push(a);
    byUser.set(a.user_id, list);
  }

  const dates = eachDate(from, to);
  const result = new Map<string, Map<string, ResolvedShift>>();
  for (const userId of userIds ?? [...byUser.keys()]) {
    const own = byUser.get(userId) ?? [];
    const perDate = new Map<string, ResolvedShift>();
    for (const date of dates) perDate.set(date, resolveFromAssignments(own, shifts, date));
    result.set(userId, perDate);
  }
  return result;
}

/** The centralized lookup: the shift `userId` works on `date`. */
export async function resolveShiftForUser(
  userId: string,
  date: string,
  tenantId: string = DEFAULT_TENANT_ID
): Promise<ResolvedShift> {
  const map = await resolveShiftsForUsers([userId], date, date, tenantId);
  return (
    map.get(userId)?.get(date) ?? {
      date,
      status: 'UNASSIGNED',
      shift: null,
      assignment: null,
      source: null,
      conflict: false,
    }
  );
}
