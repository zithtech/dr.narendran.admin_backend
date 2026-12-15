import type { PoolClient } from 'pg';

import type {
  AttendanceDashboardSummary,
  AttendanceFilterParams,
  AttendancePunch,
  AttendanceRecord,
  AttendanceRegularization,
  AttendanceShift,
  AttendanceStatus,
  GeoLocationPayload,
  PunchMethod,
  PunchType,
  RegularizationStatus,
  RegularizationType,
  UserType,
} from './attendance.types.js';
import * as repository from './attendance.repository.js';
import { BadRequestError, NotFoundError } from '@/http/errors.js';
import { logger } from '@/lib/logger.js';
import { addDays as addCalendarDays, resolveShiftForUser, shiftTiming } from '@/modules/shifts/shifts.resolver.js';
import type { ResolvedShift, ShiftResolutionStatus } from '@/modules/shifts/shifts.types.js';

/**
 * Attendance days follow Indian Standard Time, like the rest of the app
 * (appointments, reminders). Using the server's own clock made the day boundary
 * depend on where the server runs: on a UTC server, check-ins between 00:00 and
 * 05:30 IST landed on the previous day's record.
 */
export const ATTENDANCE_TIME_ZONE = 'Asia/Kolkata';

/** YYYY-MM-DD of the given instant in the attendance time zone. */
export function getAttendanceDateStr(at: Date = new Date()): string {
  return at.toLocaleDateString('en-CA', { timeZone: ATTENDANCE_TIME_ZONE });
}

function getTodayDateStr(): string {
  return getAttendanceDateStr();
}

/** Offset (ms) of the attendance time zone from UTC at the given instant. */
function zoneOffsetMs(utcMs: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: ATTENDANCE_TIME_ZONE,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** UTC instant (ms) of a wall-clock date and time in the attendance time zone. */
export function attendanceWallClockToUtcMs(dateStr: string, timeStr: string, addDays = 0): number {
  const [y = 0, m = 1, d = 1] = dateStr.split('-').map(Number);
  const [hh = 0, mi = 0, ss = 0] = timeStr.split(':').map((v) => Math.floor(Number(v)));
  const guess = Date.UTC(y, m - 1, d + addDays, hh, mi, ss);
  return guess - zoneOffsetMs(guess);
}

export function calculatePunchDurations(
  punches: AttendancePunch[],
  nowMs = Date.now()
): {
  completedBreakMs: number;
  ongoingBreakMs: number;
  completedWorkMs: number;
  ongoingWorkMs: number;
  completedBreakMinutes: number;
  liveTotalBreakMinutes: number;
  liveWorkingMinutes: number;
} {
  const sorted = [...punches].sort(
    (a, b) => new Date(a.punched_at).getTime() - new Date(b.punched_at).getTime()
  );

  let completedBreakMs = 0;
  let completedWorkMs = 0;
  let workStartMs: number | null = null;
  let breakStartMs: number | null = null;

  for (const p of sorted) {
    const ts = new Date(p.punched_at).getTime();
    if (Number.isNaN(ts)) continue;

    if (p.punch_type === 'IN') {
      if (workStartMs === null) {
        workStartMs = ts;
      }
    } else if (p.punch_type === 'BREAK_START') {
      if (workStartMs !== null) {
        completedWorkMs += Math.max(0, ts - workStartMs);
        workStartMs = null;
      }
      if (breakStartMs === null) {
        breakStartMs = ts;
      }
    } else if (p.punch_type === 'BREAK_END') {
      if (breakStartMs !== null) {
        completedBreakMs += Math.max(0, ts - breakStartMs);
        breakStartMs = null;
      }
      if (workStartMs === null) {
        workStartMs = ts;
      }
    } else if (p.punch_type === 'OUT') {
      if (workStartMs !== null) {
        completedWorkMs += Math.max(0, ts - workStartMs);
        workStartMs = null;
      }
      if (breakStartMs !== null) {
        completedBreakMs += Math.max(0, ts - breakStartMs);
        breakStartMs = null;
      }
    }
  }

  const ongoingWorkMs = workStartMs !== null ? Math.max(0, nowMs - workStartMs) : 0;
  const ongoingBreakMs = breakStartMs !== null ? Math.max(0, nowMs - breakStartMs) : 0;
  const totalBreakMs = completedBreakMs + ongoingBreakMs;

  const completedBreakMinutes =
    completedBreakMs > 0 ? Math.max(1, Math.round(completedBreakMs / 60000)) : 0;
  const liveTotalBreakMinutes =
    totalBreakMs > 0 ? Math.max(1, Math.round(totalBreakMs / 60000)) : 0;
  const liveWorkingMinutes = Math.max(0, Math.floor((completedWorkMs + ongoingWorkMs) / 60000));

  return {
    completedBreakMs,
    ongoingBreakMs,
    completedWorkMs,
    ongoingWorkMs,
    completedBreakMinutes,
    liveTotalBreakMinutes,
    liveWorkingMinutes,
  };
}

// ----------------------------------------------------
// Automatic check-out of sessions left open on a past day
// ----------------------------------------------------

export const AUTO_CHECKOUT_REMARK =
  'Automatically checked out at the end of the working day (no check-out was recorded).';

/**
 * A night shift ends the next morning; its user still has this long after the
 * shift end to check out themselves before the system closes the session (at
 * the shift end time).
 */
export const OVERNIGHT_CHECKOUT_WINDOW_MS = 4 * 60 * 60 * 1000;

export interface AutoCheckoutPlan {
  checkOutAt: string;
  workingMinutes: number;
  breakMinutes: number;
  overtimeMinutes: number;
}

/**
 * Works out how a session left open on `record.date` is closed:
 * - at the end of that day's shift, when the shift ends after the last punch
 *   (a shift whose end is not after its start runs past midnight and ends the next day);
 * - otherwise at 23:59:59 of that day (attendance time zone);
 * - never before the last punch.
 * Hours are counted from that day's punches only, so nothing carries into the
 * next day. Returns null while the working day is not over yet (e.g. a night
 * shift still running), so the session stays open. A night shift also stays open
 * for OVERNIGHT_CHECKOUT_WINDOW_MS after its end, whatever was punched meanwhile.
 */
export function planAutoCheckout(
  record: Pick<
    repository.StaleOpenAttendanceRecord,
    'date' | 'check_in_time' | 'total_break_minutes' | 'shift_start' | 'shift_end' | 'shift_break_minutes'
  >,
  punches: AttendancePunch[],
  nowMs = Date.now()
): AutoCheckoutPlan | null {
  const checkInMs = new Date(record.check_in_time).getTime();
  if (Number.isNaN(checkInMs)) return null;

  const lastPunchMs = punches.reduce((max, p) => {
    const ts = new Date(p.punched_at).getTime();
    return Number.isNaN(ts) ? max : Math.max(max, ts);
  }, checkInMs);

  const endOfDayMs = attendanceWallClockToUtcMs(record.date, '23:59:59');
  let shiftEndMs: number | null = null;
  let shiftCrossesMidnight = false;
  let expectedShiftMinutes: number | null = null;
  if (record.shift_start && record.shift_end) {
    const [sh = 0, sm = 0] = record.shift_start.split(':').map(Number);
    const [eh = 0, em = 0] = record.shift_end.split(':').map(Number);
    const startMin = sh * 60 + sm;
    const endMin = eh * 60 + em;
    const crossesMidnight = endMin <= startMin;
    shiftCrossesMidnight = crossesMidnight;
    shiftEndMs = attendanceWallClockToUtcMs(record.date, record.shift_end, crossesMidnight ? 1 : 0);
    expectedShiftMinutes = Math.max(
      0,
      (crossesMidnight ? endMin + 24 * 60 - startMin : endMin - startMin) - (record.shift_break_minutes ?? 0)
    );
  }

  // Night shift: leave the user their check-out window after the shift ends. This
  // deadline depends only on the shift; a punch made inside the window moves the
  // closing time below, not the deadline.
  if (shiftCrossesMidnight && shiftEndMs !== null && nowMs < shiftEndMs + OVERNIGHT_CHECKOUT_WINDOW_MS) return null;

  let closeMs: number;
  if (shiftEndMs !== null && shiftEndMs > lastPunchMs) closeMs = shiftEndMs;
  else if (endOfDayMs > lastPunchMs) closeMs = endOfDayMs;
  else closeMs = lastPunchMs;

  if (closeMs > nowMs) return null;

  const checkOutAt = new Date(closeMs).toISOString();
  let workingMinutes: number;
  let breakMinutes: number;
  if (punches.length > 0) {
    // The synthetic OUT also ends a break that was still running.
    const durations = calculatePunchDurations(
      [...punches, { punch_type: 'OUT', punched_at: checkOutAt } as AttendancePunch],
      closeMs
    );
    workingMinutes = durations.liveWorkingMinutes;
    breakMinutes = Math.max(record.total_break_minutes || 0, durations.completedBreakMinutes);
  } else {
    breakMinutes = record.total_break_minutes || 0;
    const totalMinutes = Math.max(0, Math.floor((closeMs - checkInMs) / 60000));
    workingMinutes = Math.max(0, totalMinutes - breakMinutes);
  }

  const overtimeMinutes =
    expectedShiftMinutes !== null && workingMinutes > expectedShiftMinutes
      ? workingMinutes - expectedShiftMinutes
      : 0;

  return { checkOutAt, workingMinutes, breakMinutes, overtimeMinutes };
}

/**
 * Closes every session that is still open from a day before today. Safe to run
 * from several places at once: each record is re-read, calculated and closed
 * under the user's attendance lock, the same one manual punches take.
 * Returns how many records were closed.
 */
export async function closeStaleOpenSessions(
  options: { userId?: string; nowMs?: number } = {}
): Promise<number> {
  const nowMs = options.nowMs ?? Date.now();
  const today = getAttendanceDateStr(new Date(nowMs));
  const stale = await repository.findStaleOpenRecords(today, options.userId);
  let closed = 0;
  for (const rec of stale) {
    const updated = await repository.withUserAttendanceLock(rec.tenant_id, rec.user_id, async (db) => {
      const current = await repository.lockStaleOpenRecord(rec.id, db);
      if (!current) return null;
      const punches = await repository.getPunchesForRecord(current.id, db);
      const plan = planAutoCheckout(current, punches, nowMs);
      if (!plan) return null;
      return repository.autoCloseAttendanceRecord(
        { recordId: current.id, tenantId: current.tenant_id, remark: AUTO_CHECKOUT_REMARK, ...plan },
        db
      );
    });
    if (updated) closed++;
  }
  if (closed > 0) {
    logger.info({ closed, userId: options.userId }, '[Attendance] Auto checked-out sessions left open on a past day');
  }
  return closed;
}

const GLOBAL_SWEEP_MIN_INTERVAL_MS = 60_000;
let lastGlobalSweepMs = 0;
let globalSweep: Promise<number> | null = null;

/**
 * Runs before attendance is read or punched so no past-day session is ever
 * shown or counted as still running. A user-scoped call always runs; the
 * all-users call (admin views) runs at most once a minute and shares an
 * in-flight sweep. A failure is logged and never blocks the request.
 */
async function ensureStaleSessionsClosed(userId?: string): Promise<void> {
  try {
    if (userId) {
      await closeStaleOpenSessions({ userId });
      return;
    }
    if (globalSweep) {
      await globalSweep;
      return;
    }
    if (Date.now() - lastGlobalSweepMs < GLOBAL_SWEEP_MIN_INTERVAL_MS) return;
    lastGlobalSweepMs = Date.now();
    globalSweep = closeStaleOpenSessions();
    try {
      await globalSweep;
    } finally {
      globalSweep = null;
    }
  } catch (err) {
    logger.warn({ err, userId }, '[Attendance] Could not auto check-out stale sessions');
  }
}

/** Periodic sweep so stale sessions are closed even when nobody opens attendance. */
export class AttendanceAutoCheckoutWorker {
  private timer: NodeJS.Timeout | null = null;
  private startupTimer: NodeJS.Timeout | null = null;
  private running = false;

  public start(intervalMs: number = 15 * 60 * 1000): void {
    if (this.timer) return;
    this.startupTimer = setTimeout(() => void this.runOnce(), 15_000);
    this.timer = setInterval(() => void this.runOnce(), intervalMs);
  }

  public stop(): void {
    if (this.startupTimer) clearTimeout(this.startupTimer);
    if (this.timer) clearInterval(this.timer);
    this.startupTimer = null;
    this.timer = null;
  }

  public async runOnce(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      return await closeStaleOpenSessions();
    } catch (err) {
      logger.warn({ err }, '[Attendance] Auto check-out sweep failed');
      return 0;
    } finally {
      this.running = false;
    }
  }
}

export const attendanceAutoCheckoutWorker = new AttendanceAutoCheckoutWorker();

// ----------------------------------------------------
// Shift context (from the centralized Shift Management resolver)
// ----------------------------------------------------

/** The shift shown to the user: what they work today, or what their open record was worked under. */
export interface ActiveShiftInfo {
  id: string | null;
  name: string;
  code: string | null;
  start_time: string;
  end_time: string;
  break_minutes: number;
  grace_period_minutes: number;
  crosses_midnight: boolean;
  working_minutes: number;
}

function shiftInfoFromResolved(r: ResolvedShift): ActiveShiftInfo | null {
  if (r.status !== 'ASSIGNED' || !r.shift) return null;
  const t = shiftTiming(r.shift.start_time, r.shift.end_time, r.shift.break_minutes);
  return {
    id: r.shift.id,
    name: r.shift.name,
    code: r.shift.code,
    start_time: r.shift.start_time,
    end_time: r.shift.end_time,
    break_minutes: r.shift.break_minutes ?? 0,
    grace_period_minutes: r.shift.grace_period_minutes ?? 0,
    crosses_midnight: t.crossesMidnight,
    working_minutes: t.workingMinutes,
  };
}

function shiftInfoFromRecord(record: AttendanceRecord): ActiveShiftInfo | null {
  if (!record.shift_name || !record.shift_start_time || !record.shift_end_time) return null;
  const t = shiftTiming(record.shift_start_time, record.shift_end_time, record.shift_break_minutes ?? 0);
  return {
    id: record.shift_id ?? null,
    name: record.shift_name,
    code: record.shift_code ?? null,
    start_time: record.shift_start_time,
    end_time: record.shift_end_time,
    break_minutes: record.shift_break_minutes ?? 0,
    grace_period_minutes: record.shift_grace_minutes ?? 0,
    crosses_midnight: t.crossesMidnight,
    working_minutes: t.workingMinutes,
  };
}

interface DutyContext {
  /** Attendance date the current punch / status belongs to. */
  dutyDate: string;
  record: AttendanceRecord | null;
  resolved: ResolvedShift;
}

/**
 * Which attendance day "now" belongs to. Normally today; but an overnight shift
 * (e.g. 21:30-07:30) that started yesterday and has not ended yet still belongs
 * to yesterday, so its check-out, breaks and status land on the same record.
 */
async function resolveDutyContext(userId: string, tenantId: string, nowMs = Date.now()): Promise<DutyContext> {
  const today = getAttendanceDateStr(new Date(nowMs));
  const yesterday = addCalendarDays(today, -1);
  const [todayRecord, yesterdayRecord] = await Promise.all([
    repository.findAttendanceRecord(userId, today, tenantId),
    repository.findAttendanceRecord(userId, yesterday, tenantId),
  ]);
  const isOpen = (r: AttendanceRecord | null) => Boolean(r?.check_in_time && !r.check_out_time);

  if (isOpen(todayRecord)) {
    return { dutyDate: today, record: todayRecord, resolved: await resolveShiftForUser(userId, today, tenantId) };
  }
  // Sessions from earlier days are closed by the auto check-out before this
  // runs, so an open record from yesterday is a night shift still in progress.
  if (isOpen(yesterdayRecord)) {
    return { dutyDate: yesterday, record: yesterdayRecord, resolved: await resolveShiftForUser(userId, yesterday, tenantId) };
  }
  if (!yesterdayRecord?.check_in_time && !todayRecord?.check_in_time) {
    const prev = await resolveShiftForUser(userId, yesterday, tenantId);
    if (
      prev.status === 'ASSIGNED' &&
      prev.shift?.crosses_midnight &&
      nowMs < attendanceWallClockToUtcMs(yesterday, prev.shift.end_time, 1)
    ) {
      return { dutyDate: yesterday, record: null, resolved: prev };
    }
  }
  return { dutyDate: today, record: todayRecord, resolved: await resolveShiftForUser(userId, today, tenantId) };
}

export async function getTodayStatus(
  userId: string,
  userType: UserType = 'STAFF',
  tenantId = repository.DEFAULT_TENANT_ID
): Promise<{
  isCheckedIn: boolean;
  isOnBreak: boolean;
  record: AttendanceRecord | null;
  activeShift: ActiveShiftInfo | null;
  /** ASSIGNED, WEEK_OFF or UNASSIGNED, from Shift Management. */
  shiftStatus: ShiftResolutionStatus;
  dutyDate: string;
  user: {
    id: string;
    name: string;
    role: string;
    department: string;
    specialization?: string | undefined;
    email: string;
    userType: UserType;
  } | null;
  punches: AttendancePunch[];
  elapsedWorkingMinutes: number;
}> {
  await ensureStaleSessionsClosed(userId);
  const [{ dutyDate, record, resolved }, userProfile] = await Promise.all([
    resolveDutyContext(userId, tenantId),
    repository.getUserProfile(userId),
  ]);
  void userType;

  // A record keeps the shift it was worked under; otherwise show today's assignment.
  const recordShift = record ? shiftInfoFromRecord(record) : null;
  const activeShift = recordShift ?? shiftInfoFromResolved(resolved);
  const shiftStatus: ShiftResolutionStatus = recordShift
    ? 'ASSIGNED'
    : ((record?.shift_status as ShiftResolutionStatus | null | undefined) ?? resolved.status);

  if (!record) {
    return {
      isCheckedIn: false,
      isOnBreak: false,
      record: null,
      activeShift,
      shiftStatus,
      dutyDate,
      user: userProfile,
      punches: [],
      elapsedWorkingMinutes: 0,
    };
  }

  const punches = await repository.getPunchesForRecord(record.id);

  let isCheckedIn = false;
  let isOnBreak = false;

  if (punches.length > 0) {
    const lastPunch = punches[punches.length - 1];
    if (lastPunch) {
      if (lastPunch.punch_type === 'IN' || lastPunch.punch_type === 'BREAK_END') {
        isCheckedIn = true;
      } else if (lastPunch.punch_type === 'BREAK_START') {
        isCheckedIn = true;
        isOnBreak = true;
      } else if (lastPunch.punch_type === 'OUT') {
        isCheckedIn = false;
      }
    }
  }

  const durations = calculatePunchDurations(punches);
  const effectiveBreakMinutes = Math.max(
    record.total_break_minutes || 0,
    durations.liveTotalBreakMinutes
  );

  // Calculate live elapsed working minutes if currently checked in (frozen while on break)
  let elapsedWorkingMinutes = record.total_working_minutes;
  if (isCheckedIn) {
    if (punches.length > 0) {
      elapsedWorkingMinutes = durations.liveWorkingMinutes;
    } else if (record.check_in_time) {
      const checkInTime = new Date(record.check_in_time).getTime();
      const nowTime = Date.now();
      const liveMinutes = Math.max(0, Math.floor((nowTime - checkInTime) / 60000));
      elapsedWorkingMinutes = Math.max(0, liveMinutes - effectiveBreakMinutes);
    }
  }

  return {
    isCheckedIn,
    isOnBreak,
    record: {
      ...record,
      total_break_minutes: effectiveBreakMinutes,
    },
    activeShift,
    shiftStatus,
    dutyDate,
    user: userProfile,
    punches,
    elapsedWorkingMinutes,
  };
}

interface PunchInput {
  userId: string;
  userType: UserType;
  punchType: PunchType;
  method?: PunchMethod | undefined;
  location?: GeoLocationPayload | null | undefined;
  ip?: string | null | undefined;
  device?: string | null | undefined;
  hospitalId?: string | undefined;
  tenantId?: string | undefined;
}

interface PunchResult {
  punch: AttendancePunch;
  record: AttendanceRecord;
  message: string;
}

export async function punch(data: PunchInput): Promise<PunchResult> {
  const { userId, userType, tenantId = repository.DEFAULT_TENANT_ID } = data;
  // Close a session forgotten on a previous day before today's punch, so the
  // new day always starts fresh and no hours carry over.
  await ensureStaleSessionsClosed(userId);

  // Resolve user profile to ensure accurate role categorization (ADMIN, DOCTOR, STAFF)
  const userProfile = await repository.getUserProfile(userId);
  const effectiveUserType: UserType = userProfile?.userType || userType || 'STAFF';

  // The attendance day this punch belongs to, and the shift assigned for it in
  // Shift Management (no default shift).
  const { dutyDate, resolved } = await resolveDutyContext(userId, tenantId);
  return repository.withUserAttendanceLock(tenantId, userId, (db) =>
    recordPunch(db, { ...data, tenantId, userType: effectiveUserType }, dutyDate, resolved)
  );
}

/** Checks and saves one punch. Runs under the user's attendance lock. */
async function recordPunch(
  db: PoolClient,
  data: PunchInput & { tenantId: string },
  todayStr: string,
  resolved: ResolvedShift
): Promise<PunchResult> {
  const { userId, userType: effectiveUserType, punchType, location, ip, device, hospitalId, tenantId } = data;
  // Read again under the lock: another punch, a correction or the automatic
  // check-out may have changed the record since the duty day was worked out.
  let record = await repository.lockAttendanceRecord(userId, todayStr, tenantId, db);
  // Taken after the wait for the lock, so punches are always in time order.
  const now = new Date();

  if (punchType === 'IN') {
    if (record && record.check_in_time && !record.check_out_time) {
      throw new BadRequestError('You are already checked in for today.');
    }
    // One working day per date: after clocking out, the same day cannot be
    // started again. Without this, a second IN overwrote the day's check-in
    // time while keeping the old check-out.
    if (record && record.check_in_time && record.check_out_time) {
      throw new BadRequestError('Your shift for today is already completed. You can clock in again tomorrow.');
    }

    // Late when checking in after the assigned shift's start plus its grace
    // period (attendance time zone). Unassigned / weekly-off days are never late.
    const assignedShift = resolved.status === 'ASSIGNED' ? resolved.shift : null;
    let initialStatus: AttendanceStatus = 'PRESENT';
    if (assignedShift) {
      const lateAfterMs =
        attendanceWallClockToUtcMs(todayStr, assignedShift.start_time) +
        (assignedShift.grace_period_minutes ?? 0) * 60_000;
      if (now.getTime() > lateAfterMs) {
        initialStatus = 'LATE';
      }
    }

    record = await repository.upsertAttendanceRecord({
      tenant_id: tenantId,
      hospital_id: hospitalId || 'default',
      userId,
      user_type: effectiveUserType,
      date: todayStr,
      shift_id: assignedShift?.id || null,
      // Snapshot: history keeps these even if the shift is edited later.
      shift_name: assignedShift?.name ?? null,
      shift_code: assignedShift?.code ?? null,
      shift_start_time: assignedShift?.start_time ?? null,
      shift_end_time: assignedShift?.end_time ?? null,
      shift_break_minutes: assignedShift ? assignedShift.break_minutes ?? 0 : null,
      shift_grace_minutes: assignedShift ? assignedShift.grace_period_minutes ?? 0 : null,
      shift_assignment_id: resolved.assignment?.id ?? null,
      shift_status: resolved.status,
      remarks:
        resolved.status === 'WEEK_OFF'
          ? 'Checked in on a weekly off day.'
          : resolved.status === 'UNASSIGNED'
            ? 'Checked in without an assigned shift.'
            : null,
      check_in_time: now.toISOString(),
      status: initialStatus,
      check_in_method: data.method || 'WEB_PORTAL',
      check_in_ip: ip ?? null,
      check_in_device: device ?? null,
      check_in_location: location ?? null,
    }, db);

    const punchRecord = await repository.insertPunch(
      record.id,
      'IN',
      location ?? null,
      ip ?? null,
      device ?? null,
      'VERIFIED',
      tenantId,
      now.toISOString(),
      db
    );

    return {
      punch: punchRecord,
      record,
      message: initialStatus === 'LATE'
        ? 'Checked in successfully (marked late based on shift timing).'
        : 'Checked in on time successfully.',
    };
  }

  // For OUT, BREAK_START, BREAK_END: record must exist
  if (!record || !record.check_in_time) {
    throw new BadRequestError('Cannot punch out or take break without checking in first.');
  }

  if (punchType === 'OUT') {
    if (record.check_out_time) {
      throw new BadRequestError('You have already checked out for today.');
    }

    const existingPunches = await repository.getPunchesForRecord(record.id, db);
    const punchRecord = await repository.insertPunch(
      record.id,
      'OUT',
      location ?? null,
      ip ?? null,
      device ?? null,
      'VERIFIED',
      tenantId,
      now.toISOString(),
      db
    );
    const allPunches = [...existingPunches, punchRecord];
    const durations = calculatePunchDurations(allPunches, now.getTime());

    const checkInTime = new Date(record.check_in_time).getTime();
    const checkOutTime = now.getTime();
    const totalMinutes = Math.max(0, Math.floor((checkOutTime - checkInTime) / 60000));
    const totalBreakMinutes = Math.max(
      record.total_break_minutes || 0,
      durations.completedBreakMinutes
    );
    const workingMinutes =
      existingPunches.length > 0
        ? durations.liveWorkingMinutes
        : Math.max(0, totalMinutes - totalBreakMinutes);

    // When turning off attendance (punching out), status must remain PRESENT (or retain LATE if arrived late), never ABSENT.
    const finalStatus: AttendanceStatus =
      record.status === 'LATE' || record.status === 'ON_DUTY_ROUNDS'
        ? record.status
        : 'PRESENT';

    const overtimeMinutes = overtimeAgainstShift(record, workingMinutes);

    record = await repository.upsertAttendanceRecord({
      tenant_id: tenantId,
      hospital_id: hospitalId || 'default',
      userId,
      user_type: effectiveUserType,
      date: todayStr,
      check_out_time: now.toISOString(),
      total_working_minutes: workingMinutes,
      total_break_minutes: totalBreakMinutes,
      overtime_minutes: overtimeMinutes,
      status: finalStatus,
      check_out_location: location ?? null,
    }, db);

    return {
      punch: punchRecord,
      record,
      message: `Checked out successfully. Total working time: ${Math.floor(workingMinutes / 60)}h ${workingMinutes % 60}m.`,
    };
  }

  // Handle BREAK_START & BREAK_END
  if (record.check_out_time) {
    throw new BadRequestError('You have already checked out for today.');
  }
  const punches = await repository.getPunchesForRecord(record.id, db);
  const lastPunch = punches[punches.length - 1];

  if (punchType === 'BREAK_START') {
    if (lastPunch && lastPunch.punch_type === 'BREAK_START') {
      throw new BadRequestError('You are already on a break.');
    }

    const punchRecord = await repository.insertPunch(
      record.id,
      'BREAK_START',
      location ?? null,
      ip ?? null,
      device ?? null,
      'VERIFIED',
      tenantId,
      now.toISOString(),
      db
    );

    return {
      punch: punchRecord,
      record,
      message: 'Break started. Working timer paused.',
    };
  }

  if (punchType === 'BREAK_END') {
    if (!lastPunch || lastPunch.punch_type !== 'BREAK_START') {
      throw new BadRequestError('Cannot end break without starting a break first.');
    }

    const breakStartMs = new Date(lastPunch.punched_at).getTime();
    const breakEndMs = now.getTime();
    const additionalBreakMs = Math.max(0, breakEndMs - breakStartMs);
    const additionalBreakMinutes =
      additionalBreakMs > 0 ? Math.max(1, Math.round(additionalBreakMs / 60000)) : 0;

    const punchRecord = await repository.insertPunch(
      record.id,
      'BREAK_END',
      location ?? null,
      ip ?? null,
      device ?? null,
      'VERIFIED',
      tenantId,
      now.toISOString(),
      db
    );

    const durations = calculatePunchDurations([...punches, punchRecord], breakEndMs);
    const newTotalBreakMinutes = Math.max(
      durations.completedBreakMinutes,
      (record.total_break_minutes || 0) + additionalBreakMinutes
    );

    record = await repository.upsertAttendanceRecord({
      tenant_id: tenantId,
      userId,
      user_type: effectiveUserType,
      date: todayStr,
      total_break_minutes: newTotalBreakMinutes,
    }, db);

    const breakLabel =
      additionalBreakMs < 60000
        ? `${Math.max(1, Math.round(additionalBreakMs / 1000))} secs`
        : `${additionalBreakMinutes} mins`;

    return {
      punch: punchRecord,
      record,
      message: `Break ended (${breakLabel}). Working timer resumed.`,
    };
  }

  throw new BadRequestError('Invalid punch action.');
}

export async function getMyHistory(
  userId: string,
  startDate?: string,
  endDate?: string,
  tenantId = repository.DEFAULT_TENANT_ID
): Promise<{
  history: AttendanceRecord[];
  kpis: {
    totalDays: number;
    presentDays: number;
    lateDays: number;
    halfDays: number;
    absentDays: number;
    totalHoursWorked: number;
    averageDailyHours: number;
  };
}> {
  const now = new Date();
  const start = startDate || new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split('T')[0] || getTodayDateStr();
  const end = endDate || new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString().split('T')[0] || getTodayDateStr();

  await ensureStaleSessionsClosed(userId);
  const history = await repository.getUserAttendanceHistory(userId, start, end, tenantId);

  let presentDays = 0;
  let lateDays = 0;
  let halfDays = 0;
  let absentDays = 0;
  let totalWorkingMinutes = 0;

  for (const item of history) {
    if (item.status === 'PRESENT') presentDays++;
    else if (item.status === 'LATE') {
      lateDays++;
      presentDays++; // Late arrivals still count as present
    } else if (item.status === 'HALF_DAY') halfDays++;
    else if (item.status === 'ABSENT') absentDays++;

    totalWorkingMinutes += item.total_working_minutes || 0;
  }

  const totalDays = history.length;
  const totalHoursWorked = +(totalWorkingMinutes / 60).toFixed(1);
  const averageDailyHours = presentDays > 0 ? +(totalHoursWorked / presentDays).toFixed(1) : 0;

  return {
    history,
    kpis: {
      totalDays,
      presentDays,
      lateDays,
      halfDays,
      absentDays,
      totalHoursWorked,
      averageDailyHours,
    },
  };
}

export async function getAdminDashboardSummary(
  date?: string,
  tenantId = repository.DEFAULT_TENANT_ID,
  endDate?: string
): Promise<AttendanceDashboardSummary> {
  const targetDate = date || getTodayDateStr();
  await ensureStaleSessionsClosed();
  return repository.getAdminDashboardStats(targetDate, tenantId, endDate || targetDate);
}

const EXPORT_PAGE_SIZE = 1000;

/** Every record matching the filters, read page by page so that a long range is never cut off. */
export async function getAllAdminRecords(
  filters: AttendanceFilterParams,
  tenantId = repository.DEFAULT_TENANT_ID
): Promise<AttendanceRecord[]> {
  await ensureStaleSessionsClosed();
  const all: AttendanceRecord[] = [];
  for (let page = 1; ; page += 1) {
    const { records, total } = await repository.getAdminAttendanceRecords(
      { ...filters, page, limit: EXPORT_PAGE_SIZE },
      tenantId
    );
    all.push(...records);
    if (records.length < EXPORT_PAGE_SIZE || all.length >= total) return all;
  }
}

export async function getAdminRecords(
  filters: AttendanceFilterParams,
  tenantId = repository.DEFAULT_TENANT_ID
): Promise<{ records: AttendanceRecord[]; total: number }> {
  await ensureStaleSessionsClosed();
  return repository.getAdminAttendanceRecords(filters, tenantId);
}

function normalizeToIsoWithTz(dateTimeStr?: string | null): string | null {
  if (!dateTimeStr) return null;
  const trimmed = dateTimeStr.trim();
  // If already has Z or timezone offset like +05:30 or -04:00
  if (trimmed.endsWith('Z') || /[+-]\d{2}(:?\d{2})?$/.test(trimmed)) {
    return trimmed;
  }
  // If naive string (e.g. "2026-11-17T09:00:00" or "2026-11-17 09:00:00"), default to Indian Standard Time (+05:30)
  return `${trimmed.replace(' ', 'T')}+05:30`;
}

export async function createManualEntry(
  adminUserId: string,
  data: {
    userId: string;
    userType: UserType;
    date: string;
    shiftId?: string | undefined;
    checkInTime?: string | undefined;
    checkOutTime?: string | undefined;
    status: AttendanceStatus;
    reason: string;
    remarks?: string | undefined;
    hospitalId?: string | undefined;
    tenantId?: string | undefined;
  }
): Promise<AttendanceRecord> {
  if (!data.reason || !data.reason.trim()) {
    throw new BadRequestError('A mandatory reason is required for manual attendance entries.');
  }

  const normalizedIn = normalizeToIsoWithTz(data.checkInTime);
  const normalizedOut = normalizeToIsoWithTz(data.checkOutTime);

  let workingMinutes = 0;
  if (normalizedIn && normalizedOut) {
    const inMs = new Date(normalizedIn).getTime();
    const outMs = new Date(normalizedOut).getTime();
    workingMinutes = Math.max(0, Math.floor((outMs - inMs) / 60000));
  }

  const userProfile = await repository.getUserProfile(data.userId);
  const effectiveUserType: UserType =
    (data.userType && data.userType !== 'STAFF')
      ? data.userType
      : (userProfile?.userType || data.userType || 'STAFF');

  const tenantId = data.tenantId || repository.DEFAULT_TENANT_ID;
  // The record and its punches change together, or not at all.
  return repository.withUserAttendanceLock(tenantId, data.userId, async (db) => {
    const existing = await repository.lockAttendanceRecord(data.userId, data.date, tenantId, db);
    const record = await repository.upsertAttendanceRecord(
      {
        tenant_id: tenantId,
        hospital_id: data.hospitalId || 'default',
        userId: data.userId,
        user_type: effectiveUserType,
        date: data.date,
        shift_id: data.shiftId || null,
        check_in_time: normalizedIn ?? null,
        check_out_time: normalizedOut ?? null,
        total_working_minutes: workingMinutes,
        status: existing?.status === 'PRESENT' ? 'PRESENT' : data.status,
        check_in_method: 'MANUAL_ADMIN',
        is_manual_entry: true,
        manual_reason: data.reason.trim(),
        approved_by: adminUserId,
        remarks: data.remarks ?? null,
      },
      db
    );

    if (normalizedIn) {
      const addPunch = (type: PunchType, at: string) =>
        repository.insertPunch(record.id, type, null, null, 'Manual Admin Entry', 'VERIFIED', record.tenant_id, at, db);
      await repository.clearPunchesForRecord(record.id, db);
      await addPunch('IN', record.check_in_time || normalizedIn);
      if (normalizedOut) await addPunch('OUT', record.check_out_time || normalizedOut);
    }

    return record;
  });
}

export async function deleteAttendanceRecord(recordId: string, tenantId = repository.DEFAULT_TENANT_ID): Promise<boolean> {
  return repository.deleteAttendanceRecord(recordId, tenantId);
}

// Shifts
export async function getAllShifts(tenantId = repository.DEFAULT_TENANT_ID): Promise<AttendanceShift[]> {
  return repository.getAllShifts(tenantId);
}

export async function createShift(data: Partial<AttendanceShift>): Promise<AttendanceShift> {
  if (!data.name || !data.code || !data.start_time || !data.end_time) {
    throw new BadRequestError('Shift name, code, start time, and end time are required.');
  }
  return repository.createShift(data);
}

export async function updateShift(shiftId: string, data: Partial<AttendanceShift>): Promise<AttendanceShift> {
  const updated = await repository.updateShift(shiftId, data);
  if (!updated) throw new NotFoundError('Shift not found.');
  return updated;
}

export async function assignUserShift(data: {
  userId: string;
  shiftId: string;
  userType: UserType;
  dayOfWeek?: number | null | undefined;
  specificDate?: string | null | undefined;
  effectiveFrom: string;
  effectiveTo?: string | null | undefined;
  assignedBy?: string | null | undefined;
  tenantId?: string | undefined;
}) {
  return repository.assignUserShift(data);
}

// Regularization
const isClockTime = (value?: string | null) => /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(value?.trim() ?? '');

/** The form sends a clock time ("11:00") or an empty string; a full timestamp is accepted too. */
function requestedTimeToIso(date: string, value?: string | null): string | null {
  if (!value?.trim()) return null;
  const iso = normalizeToIsoWithTz(isClockTime(value) ? `${date}T${value.trim()}` : value);
  if (!iso || Number.isNaN(new Date(iso).getTime())) throw new BadRequestError('Invalid check-in or check-out time.');
  return iso;
}

export async function submitRegularization(data: {
  userId: string;
  recordId?: string | null | undefined;
  date: string;
  requestType: RegularizationType;
  requestedCheckIn?: string | null | undefined;
  requestedCheckOut?: string | null | undefined;
  reason: string;
  tenantId?: string | undefined;
}): Promise<AttendanceRegularization> {
  if (!data.reason || !data.reason.trim()) {
    throw new BadRequestError('Reason is required for attendance regularization.');
  }

  const requestedCheckIn = requestedTimeToIso(data.date, data.requestedCheckIn);
  let requestedCheckOut = requestedTimeToIso(data.date, data.requestedCheckOut);
  if (requestedCheckOut) {
    const tenantId = data.tenantId ?? repository.DEFAULT_TENANT_ID;
    const record = await repository.findAttendanceRecord(data.userId, data.date, tenantId);
    const checkInMs = toMs(requestedCheckIn ?? record?.check_in_time);
    if (checkInMs !== null && new Date(requestedCheckOut).getTime() <= checkInMs) {
      // A bare "06:30" on a night shift means the next morning.
      const shift = record?.shift_start_time
        ? shiftInfoFromRecord(record)
        : shiftInfoFromResolved(await resolveShiftForUser(data.userId, data.date, tenantId));
      if (!isClockTime(data.requestedCheckOut) || !shift?.crosses_midnight) {
        throw new BadRequestError('Check-out must be after the check-in.');
      }
      requestedCheckOut = requestedTimeToIso(addCalendarDays(data.date, 1), data.requestedCheckOut);
    }
  }
  return repository.createRegularizationRequest({ ...data, requestedCheckIn, requestedCheckOut });
}

export async function getMyRegularizations(
  userId: string,
  tenantId = repository.DEFAULT_TENANT_ID
): Promise<AttendanceRegularization[]> {
  return repository.getUserRegularizations(userId, tenantId);
}

export async function getAllRegularizations(
  status?: RegularizationStatus | 'ALL' | undefined,
  tenantId = repository.DEFAULT_TENANT_ID
): Promise<AttendanceRegularization[]> {
  return repository.getAllRegularizations(status, tenantId);
}

export async function reviewRegularization(
  id: string,
  status: 'APPROVED' | 'REJECTED',
  reviewerId: string,
  rejectionReason?: string | undefined
): Promise<AttendanceRegularization> {
  const request = await repository.findRegularization(id);
  if (!request) throw new NotFoundError('Regularization request not found.');
  const profile = status === 'APPROVED' ? await repository.getUserProfile(request.user_id) : null;

  // The decision, the record and its punches are saved together, or not at all.
  return repository.withUserAttendanceLock(request.tenant_id, request.user_id, async (db) => {
    const updated = await repository.updateRegularizationStatus(id, status, reviewerId, rejectionReason, db);
    if (!updated) throw new NotFoundError('Regularization request not found.');
    if (status === 'APPROVED' && updated.date) {
      await applyCorrection(updated, reviewerId, profile?.userType, db);
    }
    return updated;
  });
}

/** Writes an approved correction to the record and to the punches its hours are counted from. */
async function applyCorrection(
  request: AttendanceRegularization,
  reviewerId: string,
  userType: UserType | undefined,
  db: PoolClient
): Promise<void> {
  const existing = await repository.lockAttendanceRecord(request.user_id, request.date, request.tenant_id, db);
  // A side the request leaves empty keeps the time already recorded.
  const checkInMs = toMs(request.requested_check_in ?? existing?.check_in_time);
  const checkOutMs = toMs(request.requested_check_out ?? existing?.check_out_time);
  if (checkInMs !== null && checkOutMs !== null && checkOutMs <= checkInMs) {
    throw new BadRequestError('The corrected check-out must be after the check-in.');
  }

  const punches = existing ? await repository.getPunchesForRecord(existing.id, db) : [];
  const corrected = correctPunches(punches, checkInMs, checkOutMs);
  const durations = calculatePunchDurations(corrected as AttendancePunch[]);
  // An open day has no total yet; it is counted at check-out.
  const workingMinutes = checkOutMs === null ? 0 : durations.liveWorkingMinutes;

  const record = await repository.upsertAttendanceRecord(
    {
      tenant_id: request.tenant_id,
      userId: request.user_id,
      user_type: existing?.user_type ?? userType ?? 'STAFF',
      date: request.date,
      check_in_time: toIso(checkInMs),
      check_out_time: toIso(checkOutMs),
      total_working_minutes: workingMinutes,
      total_break_minutes: durations.completedBreakMinutes,
      overtime_minutes: existing ? overtimeAgainstShift(existing, workingMinutes) : 0,
      status: 'PRESENT',
      check_in_method: existing?.check_in_method ?? 'WEB_PORTAL',
      is_manual_entry: true,
      manual_reason: `Regularization approved: ${request.reason}`,
      approved_by: reviewerId,
    },
    db
  );

  const kept = new Set(corrected.map((p) => p.id));
  const removed = punches.filter((p) => !kept.has(p.id)).map((p) => p.id);
  if (removed.length > 0) await repository.deletePunches(removed, db);
  for (const p of corrected) {
    if (p.id) continue;
    await repository.insertPunch(
      record.id, p.punch_type, null, null, 'Approved Correction', 'VERIFIED', record.tenant_id, p.punched_at, db
    );
  }
}

const toMs = (value: string | Date | null | undefined): number | null =>
  value ? new Date(value).getTime() : null;
const toIso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

type CorrectedPunch = Pick<AttendancePunch, 'punch_type' | 'punched_at'> & { id?: string };

/**
 * The day's punches with its check-in and check-out moved to the given times.
 * Punches between them stay as they are; those outside are dropped. A break that
 * was running at the new check-in starts there, and one still running at the new
 * check-out ends there. Entries without an id are new.
 */
export function correctPunches(
  punches: AttendancePunch[],
  checkInMs: number | null,
  checkOutMs: number | null
): CorrectedPunch[] {
  const at = (p: AttendancePunch) => new Date(p.punched_at).getTime();
  const middle = punches.filter((p) => !Number.isNaN(at(p))).sort((a, b) => at(a) - at(b));
  const oldIn = middle[0]?.punch_type === 'IN' ? middle.shift() : undefined;
  const oldOut = middle[middle.length - 1]?.punch_type === 'OUT' ? middle.pop() : undefined;

  const result: CorrectedPunch[] = [];
  const boundary = (type: 'IN' | 'OUT', ms: number, old: AttendancePunch | undefined) =>
    result.push(old && at(old) === ms ? old : { punch_type: type, punched_at: new Date(ms).toISOString() });

  if (checkInMs !== null) {
    boundary('IN', checkInMs, oldIn);
    const lastBefore = middle.filter((p) => at(p) <= checkInMs).pop();
    if (lastBefore?.punch_type === 'BREAK_START') {
      // 1 ms later, because punches are ordered by time and IN has to come first.
      result.push({ punch_type: 'BREAK_START', punched_at: new Date(checkInMs + 1).toISOString() });
    }
  }
  result.push(
    ...middle.filter((p) => (checkInMs === null || at(p) > checkInMs) && (checkOutMs === null || at(p) < checkOutMs))
  );
  if (checkOutMs !== null) boundary('OUT', checkOutMs, oldOut);
  return result;
}

/** Overtime against the shift the record was worked under (its snapshot), without the break. No shift, no overtime. */
function overtimeAgainstShift(
  record: Pick<AttendanceRecord, 'shift_start_time' | 'shift_end_time' | 'shift_break_minutes'>,
  workingMinutes: number
): number {
  if (!record.shift_start_time || !record.shift_end_time) return 0;
  const expected = shiftTiming(record.shift_start_time, record.shift_end_time, record.shift_break_minutes ?? 0);
  return Math.max(0, workingMinutes - expected.workingMinutes);
}
