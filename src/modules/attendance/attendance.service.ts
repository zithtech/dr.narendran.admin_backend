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

export async function getTodayStatus(
  userId: string,
  userType: UserType = 'STAFF',
  tenantId = repository.DEFAULT_TENANT_ID
): Promise<{
  isCheckedIn: boolean;
  isOnBreak: boolean;
  record: AttendanceRecord | null;
  activeShift: AttendanceShift | null;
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
  const todayStr = getTodayDateStr();
  const [record, userProfile] = await Promise.all([
    repository.findAttendanceRecord(userId, todayStr, tenantId),
    repository.getUserProfile(userId),
  ]);

  const effectiveUserType = userProfile?.userType || userType;
  const activeShift = await repository.getUserShiftForDate(userId, todayStr, effectiveUserType);

  if (!record) {
    return {
      isCheckedIn: false,
      isOnBreak: false,
      record: null,
      activeShift,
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
    user: userProfile,
    punches,
    elapsedWorkingMinutes,
  };
}

export async function punch(data: {
  userId: string;
  userType: UserType;
  punchType: PunchType;
  method?: PunchMethod | undefined;
  location?: GeoLocationPayload | null | undefined;
  ip?: string | null | undefined;
  device?: string | null | undefined;
  hospitalId?: string | undefined;
  tenantId?: string | undefined;
}): Promise<{
  punch: AttendancePunch;
  record: AttendanceRecord;
  message: string;
}> {
  const { userId, userType, punchType, location, ip, device, hospitalId, tenantId = repository.DEFAULT_TENANT_ID } = data;
  const todayStr = getTodayDateStr();

  // Resolve user profile to ensure accurate role categorization (ADMIN, DOCTOR, STAFF)
  const userProfile = await repository.getUserProfile(userId);
  const effectiveUserType: UserType = userProfile?.userType || userType || 'STAFF';

  // 1. Get or create today's attendance record
  let record = await repository.findAttendanceRecord(userId, todayStr, tenantId);
  const activeShift = await repository.getUserShiftForDate(userId, todayStr, effectiveUserType);

  const now = new Date();

  if (punchType === 'IN') {
    if (record && record.check_in_time && !record.check_out_time) {
      throw new BadRequestError('You are already checked in for today.');
    }

    // Determine initial status based on shift start and grace period
    let initialStatus: AttendanceStatus = 'PRESENT';
    if (activeShift) {
      const parts = (activeShift.start_time || '08:00:00').split(':');
      const shiftHour = parseInt(parts[0] || '8', 10);
      const shiftMinute = parseInt(parts[1] || '0', 10);
      const shiftStartTime = new Date();
      shiftStartTime.setHours(shiftHour, shiftMinute + (activeShift.grace_period_minutes || 15), 0, 0);

      if (now > shiftStartTime) {
        initialStatus = 'LATE';
      }
    }

    record = await repository.upsertAttendanceRecord({
      tenant_id: tenantId,
      hospital_id: hospitalId || 'default',
      userId,
      user_type: effectiveUserType,
      date: todayStr,
      shift_id: activeShift?.id || null,
      check_in_time: now.toISOString(),
      status: initialStatus,
      check_in_method: data.method || 'WEB_PORTAL',
      check_in_ip: ip ?? null,
      check_in_device: device ?? null,
      check_in_location: location ?? null,
    });

    const punchRecord = await repository.insertPunch(
      record.id,
      'IN',
      location ?? null,
      ip ?? null,
      device ?? null,
      'VERIFIED',
      tenantId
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

    const existingPunches = await repository.getPunchesForRecord(record.id);
    const punchRecord = await repository.insertPunch(
      record.id,
      'OUT',
      location ?? null,
      ip ?? null,
      device ?? null,
      'VERIFIED',
      tenantId,
      now.toISOString()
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

    // Overtime calculation
    let overtimeMinutes = 0;
    if (activeShift) {
      const startParts = (activeShift.start_time || '08:00:00').split(':');
      const endParts = (activeShift.end_time || '16:00:00').split(':');
      const startH = parseInt(startParts[0] || '8', 10);
      const startM = parseInt(startParts[1] || '0', 10);
      const endH = parseInt(endParts[0] || '16', 10);
      const endM = parseInt(endParts[1] || '0', 10);

      const expectedMinutes = (endH * 60 + endM) - (startH * 60 + startM);
      if (workingMinutes > expectedMinutes) {
        overtimeMinutes = workingMinutes - expectedMinutes;
      }
    }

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
    });

    return {
      punch: punchRecord,
      record,
      message: `Checked out successfully. Total working time: ${Math.floor(workingMinutes / 60)}h ${workingMinutes % 60}m.`,
    };
  }

  // Handle BREAK_START & BREAK_END
  const punches = await repository.getPunchesForRecord(record.id);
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
      now.toISOString()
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
      now.toISOString()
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
    });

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
  return repository.getAdminDashboardStats(targetDate, tenantId, endDate || targetDate);
}

const EXPORT_PAGE_SIZE = 1000;

/** Every record matching the filters, read page by page so that a long range is never cut off. */
export async function getAllAdminRecords(
  filters: AttendanceFilterParams,
  tenantId = repository.DEFAULT_TENANT_ID
): Promise<AttendanceRecord[]> {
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

  const existing = await repository.findAttendanceRecord(data.userId, data.date, data.tenantId || repository.DEFAULT_TENANT_ID);
  let finalStatus = data.status;
  if (existing && existing.status === 'PRESENT') {
    finalStatus = 'PRESENT';
  }

  const userProfile = await repository.getUserProfile(data.userId);
  const effectiveUserType: UserType =
    (data.userType && data.userType !== 'STAFF')
      ? data.userType
      : (userProfile?.userType || data.userType || 'STAFF');

  const record = await repository.upsertAttendanceRecord({
    tenant_id: data.tenantId || repository.DEFAULT_TENANT_ID,
    hospital_id: data.hospitalId || 'default',
    userId: data.userId,
    user_type: effectiveUserType,
    date: data.date,
    shift_id: data.shiftId || null,
    check_in_time: normalizedIn ?? null,
    check_out_time: normalizedOut ?? null,
    total_working_minutes: workingMinutes,
    status: finalStatus,
    check_in_method: 'MANUAL_ADMIN',
    is_manual_entry: true,
    manual_reason: data.reason.trim(),
    approved_by: adminUserId,
    remarks: data.remarks ?? null,
  });

  if (normalizedIn) {
    try {
      await repository.clearPunchesForRecord(record.id);
      await repository.insertPunch(
        record.id,
        'IN',
        null,
        null,
        'Manual Admin Entry',
        'VERIFIED',
        record.tenant_id,
        record.check_in_time || normalizedIn
      );
      if (normalizedOut) {
        await repository.insertPunch(
          record.id,
          'OUT',
          null,
          null,
          'Manual Admin Entry',
          'VERIFIED',
          record.tenant_id,
          record.check_out_time || normalizedOut
        );
      }
    } catch (_e) {}
  }

  return record;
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
  return repository.createRegularizationRequest(data);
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
  const updated = await repository.updateRegularizationStatus(id, status, reviewerId, rejectionReason);
  if (!updated) throw new NotFoundError('Regularization request not found.');

  // If approved, update or create the attendance record
  if (status === 'APPROVED' && updated.date) {
    let workingMinutes = 0;
    if (updated.requested_check_in && updated.requested_check_out) {
      const inMs = new Date(updated.requested_check_in).getTime();
      const outMs = new Date(updated.requested_check_out).getTime();
      workingMinutes = Math.max(0, Math.floor((outMs - inMs) / 60000));
    }

    await repository.upsertAttendanceRecord({
      tenant_id: updated.tenant_id,
      userId: updated.user_id,
      date: updated.date,
      check_in_time: updated.requested_check_in ?? null,
      check_out_time: updated.requested_check_out ?? null,
      total_working_minutes: workingMinutes,
      status: 'PRESENT',
      is_manual_entry: true,
      manual_reason: `Regularization approved: ${updated.reason}`,
      approved_by: reviewerId,
    });
  }

  return updated;
}
