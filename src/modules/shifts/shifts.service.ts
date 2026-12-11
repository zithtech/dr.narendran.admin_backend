import { randomUUID } from 'node:crypto';

import { pool } from '@/db/pool.js';
import { ConflictError, NotFoundError, ValidationError } from '@/http/errors.js';
import { DEFAULT_TENANT_ID } from '@/modules/attendance/attendance.repository.js';
import { getAttendanceDateStr } from '@/modules/attendance/attendance.service.js';

import * as repo from './shifts.repository.js';
import {
  addDays,
  ASSIGNMENT_PRIORITY,
  coverageWindow,
  dayNumber,
  dayOfWeek,
  eachDate,
  effectiveType,
  isValidDateStr,
  resolveShiftForUser,
  resolveShiftsForUsers,
  shiftTiming,
} from './shifts.resolver.js';
import type { AssignmentInput, ShiftInput } from './shifts.schema.js';
import {
  ASSIGNMENT_TYPES,
  type AssignmentType,
  type DirectoryUser,
  type ResolvedShift,
  type RotationPattern,
  type Shift,
  SHIFT_CATEGORIES,
  type ShiftAssignment,
} from './shifts.types.js';

const MAX_CALENDAR_DAYS = 62;
const INACTIVE_STATUSES = new Set(['INACTIVE', 'DISABLED', 'SUSPENDED', 'DELETED', 'BLOCKED', 'TERMINATED', 'RESIGNED']);
const isActivePerson = (u: DirectoryUser) => !INACTIVE_STATUSES.has(String(u.status || '').toUpperCase());
const norm = (s: string | null | undefined) => String(s ?? '').trim().toLowerCase();

const today = () => getAttendanceDateStr();
const toTime = (t: string) => (t.length === 5 ? `${t}:00` : t);

// ----------------------------------------------------
// Shifts
// ----------------------------------------------------

export async function listShifts(tenantId = DEFAULT_TENANT_ID): Promise<Shift[]> {
  return repo.listShifts(tenantId);
}

export async function getShift(id: string, tenantId = DEFAULT_TENANT_ID): Promise<Shift> {
  const shift = await repo.getShift(tenantId, id);
  if (!shift) throw new NotFoundError('Shift');
  return shift;
}

async function toShiftWrite(input: ShiftInput, tenantId: string, excludeId?: string): Promise<repo.ShiftWrite> {
  const timing = shiftTiming(input.startTime, input.endTime, 0);
  if (input.breakMinutes >= timing.durationMinutes) {
    throw new ValidationError('Break duration must be shorter than the shift.', {
      details: { breakMinutes: 'Break duration must be shorter than the shift.' },
    });
  }
  if (await repo.codeExists(tenantId, input.code, excludeId)) {
    throw new ConflictError(`Shift code "${input.code}" is already used by another shift.`);
  }
  let hospitalId: string | null = null;
  if (input.branchId) {
    const branch = (await repo.listBranches(tenantId)).find((b) => b.id === input.branchId);
    if (!branch) throw new ValidationError('Selected branch does not exist.', { details: { branchId: 'Unknown branch' } });
    hospitalId = branch.hospital_id;
  }
  const roles = [...new Set(input.applicableRoles.map((r) => r.trim()).filter(Boolean))];
  return {
    name: input.name,
    code: input.code.toUpperCase(),
    shift_type: input.category,
    description: input.description,
    start_time: toTime(input.startTime),
    end_time: toTime(input.endTime),
    break_minutes: input.breakMinutes,
    grace_period_minutes: input.gracePeriodMinutes,
    applicable_roles: roles.length > 0 ? roles : null,
    department: input.department,
    branch_id: input.branchId,
    hospital_id: hospitalId,
    color_code: input.colorCode,
    is_active: input.isActive,
  };
}

export async function createShift(input: ShiftInput, actorId: string | null, tenantId = DEFAULT_TENANT_ID): Promise<Shift> {
  const id = await repo.insertShift(tenantId, await toShiftWrite(input, tenantId), actorId);
  return getShift(id, tenantId);
}

/**
 * Editing a shift changes future resolution only: attendance records keep the
 * name and timings they were worked under (snapshot columns).
 */
export async function updateShift(id: string, input: ShiftInput, actorId: string | null, tenantId = DEFAULT_TENANT_ID): Promise<Shift> {
  await getShift(id, tenantId);
  await repo.updateShift(tenantId, id, await toShiftWrite(input, tenantId, id), actorId);
  return getShift(id, tenantId);
}

export async function setShiftStatus(id: string, active: boolean, actorId: string | null, tenantId = DEFAULT_TENANT_ID): Promise<Shift> {
  await getShift(id, tenantId);
  await repo.setShiftActive(tenantId, id, active, actorId);
  return getShift(id, tenantId);
}

export async function deleteShift(id: string, tenantId = DEFAULT_TENANT_ID): Promise<void> {
  const shift = await getShift(id, tenantId);
  const deps = await repo.countShiftDependents(tenantId, id);
  if (deps.assignments > 0 || deps.attendance > 0) {
    throw new ConflictError(
      `"${shift.name}" cannot be deleted: it is used by ${deps.assignments} assignment(s) and ${deps.attendance} attendance record(s). Deactivate it instead.`,
      { details: deps }
    );
  }
  await repo.deleteShift(tenantId, id);
}

// ----------------------------------------------------
// Reference data
// ----------------------------------------------------

export async function getMeta(tenantId = DEFAULT_TENANT_ID) {
  const [people, branches, shifts] = await Promise.all([
    repo.listDirectoryUsers(tenantId),
    repo.listBranches(tenantId),
    repo.listShifts(tenantId),
  ]);
  const uniq = (values: (string | null | undefined)[]) => {
    const seen = new Map<string, string>();
    for (const v of values) {
      const t = String(v ?? '').trim();
      if (t && !seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
    }
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  };
  return {
    roles: uniq([...people.map((p) => p.role), ...shifts.flatMap((s) => s.applicable_roles ?? [])]),
    departments: uniq([...people.map((p) => p.department), ...shifts.map((s) => s.department)]),
    branches,
    categories: SHIFT_CATEGORIES,
    assignmentTypes: ASSIGNMENT_TYPES,
    today: today(),
  };
}

// ----------------------------------------------------
// People with their resolved shift
// ----------------------------------------------------

export interface PeopleFilters {
  role?: string | undefined;
  department?: string | undefined;
  branchId?: string | undefined;
  userId?: string | undefined;
  search?: string | undefined;
}

function filterPeople(people: DirectoryUser[], f: PeopleFilters): DirectoryUser[] {
  const q = norm(f.search);
  return people.filter(
    (p) =>
      (!f.role || norm(p.role) === norm(f.role)) &&
      (!f.department || norm(p.department) === norm(f.department)) &&
      (!f.branchId || p.branch_id === f.branchId) &&
      (!f.userId || p.user_id === f.userId) &&
      (!q || [p.name, p.role, p.department, p.email, p.branch_name].some((v) => norm(v).includes(q)))
  );
}

const slimResolution = (r: ResolvedShift | undefined) =>
  r
    ? {
        status: r.status,
        source: r.source,
        conflict: r.conflict,
        assignment_id: r.assignment?.id ?? null,
        shift: r.shift
          ? {
              id: r.shift.id,
              name: r.shift.name,
              code: r.shift.code,
              start_time: r.shift.start_time,
              end_time: r.shift.end_time,
              color_code: r.shift.color_code,
              crosses_midnight: r.shift.crosses_midnight,
              working_minutes: r.shift.working_minutes,
            }
          : null,
      }
    : { status: 'UNASSIGNED' as const, source: null, conflict: false, assignment_id: null, shift: null };

export async function listPeople(date: string | undefined, filters: PeopleFilters, tenantId = DEFAULT_TENANT_ID) {
  const day = date && isValidDateStr(date) ? date : today();
  const people = filterPeople(await repo.listDirectoryUsers(tenantId), filters);
  const resolved = await resolveShiftsForUsers(people.map((p) => p.user_id), day, day, tenantId);
  return {
    date: day,
    users: people.map((p) => ({ ...p, active: isActivePerson(p), today: slimResolution(resolved.get(p.user_id)?.get(day)) })),
  };
}

export async function getCalendar(from: string, to: string, filters: PeopleFilters, tenantId = DEFAULT_TENANT_ID) {
  if (!isValidDateStr(from) || !isValidDateStr(to) || to < from) {
    throw new ValidationError('Provide a valid from / to date range.');
  }
  if (dayNumber(to) - dayNumber(from) + 1 > MAX_CALENDAR_DAYS) {
    throw new ValidationError(`The calendar can show at most ${MAX_CALENDAR_DAYS} days at a time.`);
  }
  const people = filterPeople(await repo.listDirectoryUsers(tenantId), filters).filter(isActivePerson);
  const resolved = await resolveShiftsForUsers(people.map((p) => p.user_id), from, to, tenantId);
  const dates = eachDate(from, to);
  let unassignedCells = 0;
  let conflictCells = 0;
  const users = people.map((p) => {
    const days: Record<string, ReturnType<typeof slimResolution>> = {};
    for (const d of dates) {
      const cell = slimResolution(resolved.get(p.user_id)?.get(d));
      if (cell.status === 'UNASSIGNED') unassignedCells++;
      if (cell.conflict) conflictCells++;
      days[d] = cell;
    }
    return { ...p, days };
  });
  return { from, to, dates, users, summary: { users: users.length, unassignedCells, conflictCells } };
}

export async function getMyShift(userId: string, date?: string, tenantId = DEFAULT_TENANT_ID) {
  const day = date && isValidDateStr(date) ? date : today();
  return resolveShiftForUser(userId, day, tenantId);
}

// ----------------------------------------------------
// Assignment history
// ----------------------------------------------------

export async function listAssignmentHistory(filters: repo.AssignmentListFilters, tenantId = DEFAULT_TENANT_ID) {
  const [rows, people, shifts] = await Promise.all([
    repo.listAssignments(tenantId, filters),
    repo.listDirectoryUsers(tenantId),
    repo.listShifts(tenantId),
  ]);
  const byId = new Map(people.map((p) => [p.user_id, p]));
  const shiftById = new Map(shifts.map((s) => [s.id, s]));
  return rows.map((a) => ({
    ...a,
    assignment_type: effectiveType(a),
    user_name: byId.get(a.user_id)?.name ?? 'Unknown user',
    user_role: a.user_role ?? byId.get(a.user_id)?.role ?? null,
    branch_name: byId.get(a.user_id)?.branch_name ?? null,
    assigned_by_name: a.assigned_by ? byId.get(a.assigned_by)?.name ?? null : null,
    cancelled_by_name: a.cancelled_by ? byId.get(a.cancelled_by)?.name ?? null : null,
    rotation_steps: (a.rotation_pattern?.steps ?? []).map((s) => ({
      ...s,
      shift_name: s.shift_id ? shiftById.get(s.shift_id)?.name ?? 'Unknown shift' : null,
      shift_code: s.shift_id ? shiftById.get(s.shift_id)?.code ?? null : null,
    })),
  }));
}

// ----------------------------------------------------
// Assigning shifts
// ----------------------------------------------------

type Plan = Omit<repo.AssignmentWrite, 'user_id' | 'user_type' | 'user_role' | 'batch_id' | 'notes' | 'approval_status'>;

interface Issue {
  user_id?: string;
  user_name?: string;
  message: string;
}

/** Turns the request into one row "template" per covered slot (same for every user). */
function buildPlans(input: AssignmentInput, issues: Issue[]): Plan[] {
  const type = input.type;
  const slotOf = (s: { shiftId?: string | null | undefined; weekOff?: boolean | undefined }, label: string) => {
    if (s.weekOff) return { shift_id: null, is_week_off: true };
    if (!s.shiftId) {
      issues.push({ message: `${label}: choose a shift or mark it as a weekly off.` });
      return { shift_id: null, is_week_off: true };
    }
    return { shift_id: s.shiftId, is_week_off: false };
  };
  const base = { day_of_week: null, specific_date: null, effective_to: null, rotation_pattern: null } as const;

  switch (type) {
    case 'DAILY':
    case 'EXCEPTION': {
      if (!input.date || !isValidDateStr(input.date)) {
        issues.push({ message: 'Choose the date this assignment applies to.' });
        return [];
      }
      return [{ ...base, assignment_type: type, specific_date: input.date, effective_from: input.date, ...slotOf(input, 'Shift') }];
    }
    case 'DATE_RANGE': {
      if (!input.effectiveFrom || !isValidDateStr(input.effectiveFrom)) {
        issues.push({ message: 'Choose the start date.' });
        return [];
      }
      return [
        {
          ...base,
          assignment_type: type,
          effective_from: input.effectiveFrom,
          effective_to: input.effectiveTo ?? null,
          ...slotOf(input, 'Shift'),
        },
      ];
    }
    case 'WEEKLY': {
      const days = input.weekdays ?? [];
      if (!input.effectiveFrom || !isValidDateStr(input.effectiveFrom)) issues.push({ message: 'Choose the effective start date.' });
      if (days.length === 0) issues.push({ message: 'Choose at least one weekday.' });
      if (new Set(days.map((d) => d.day)).size !== days.length) issues.push({ message: 'Each weekday can be set only once.' });
      if (issues.length > 0) return [];
      return days.map((d) => ({
        ...base,
        assignment_type: type,
        day_of_week: d.day,
        effective_from: input.effectiveFrom!,
        effective_to: input.effectiveTo ?? null,
        ...slotOf(d, `Weekday ${d.day}`),
      }));
    }
    case 'MONTHLY': {
      if (!input.month) {
        issues.push({ message: 'Choose the month and year.' });
        return [];
      }
      const first = `${input.month}-01`;
      const last = addDays(addDays(first, 32).slice(0, 8) + '01', -1);
      if (input.wholeMonth) {
        return [{ ...base, assignment_type: type, effective_from: first, effective_to: last, ...slotOf(input, 'Shift') }];
      }
      const entries = input.entries ?? [];
      if (entries.length === 0) issues.push({ message: 'Choose at least one date of the month.' });
      if (new Set(entries.map((e) => e.date)).size !== entries.length) issues.push({ message: 'Each date can be set only once.' });
      for (const e of entries) {
        if (!isValidDateStr(e.date) || e.date < first || e.date > last) issues.push({ message: `${e.date} is not in ${input.month}.` });
      }
      if (issues.length > 0) return [];
      return entries.map((e) => ({
        ...base,
        assignment_type: type,
        specific_date: e.date,
        effective_from: e.date,
        ...slotOf(e, e.date),
      }));
    }
    case 'ROTATIONAL': {
      const steps = input.rotation ?? [];
      if (!input.effectiveFrom || !isValidDateStr(input.effectiveFrom)) issues.push({ message: 'Choose the date the rotation starts.' });
      if (steps.length === 0) issues.push({ message: 'Add at least one step to the rotation.' });
      const cycle = steps.reduce((s, x) => s + x.days, 0);
      if (cycle > 62) issues.push({ message: 'A rotation cycle can be at most 62 days long.' });
      if (issues.length > 0) return [];
      const pattern: RotationPattern = {
        anchor: input.effectiveFrom!,
        steps: steps.map((s, i) => ({ days: s.days, shift_id: slotOf(s, `Rotation step ${i + 1}`).shift_id })),
      };
      if (pattern.steps.every((s) => !s.shift_id)) issues.push({ message: 'A rotation needs at least one working shift.' });
      return [
        {
          ...base,
          assignment_type: type,
          effective_from: input.effectiveFrom!,
          effective_to: input.effectiveTo ?? null,
          rotation_pattern: pattern,
          shift_id: null,
          is_week_off: false,
        },
      ];
    }
  }
}

type Coverage = Pick<ShiftAssignment, 'specific_date' | 'effective_from' | 'effective_to' | 'day_of_week'> & {
  assignment_type: AssignmentType | null;
};

const END = Number.MAX_SAFE_INTEGER;
const winNum = (c: Coverage): [number, number] => {
  const [f, t] = coverageWindow(c as ShiftAssignment);
  return [dayNumber(f), t === null ? END : dayNumber(t)];
};

/** Do two assignments of the same priority claim a common day? */
export function coveragesOverlap(a: Coverage, b: Coverage): boolean {
  if (ASSIGNMENT_PRIORITY[effectiveType(a)] !== ASSIGNMENT_PRIORITY[effectiveType(b)]) return false;
  const [af, at] = winNum(a);
  const [bf, bt] = winNum(b);
  const from = Math.max(af, bf);
  const to = Math.min(at, bt);
  if (from > to) return false;
  const dowA = a.specific_date ? null : a.day_of_week;
  const dowB = b.specific_date ? null : b.day_of_week;
  if (dowA === null && dowB === null) return true;
  if (dowA !== null && dowB !== null && dowA !== dowB) return false;
  const dow = (dowA ?? dowB)!;
  if (to - from >= 6) return true;
  for (let n = from; n <= to; n++) if ((n + 4) % 7 === dow) return true;
  return false;
}

/** Day windows left of `existing` after removing `cut` windows (for replace). */
function remainingWindows(existing: [number, number], cuts: [number, number][]): [number, number][] {
  let parts: [number, number][] = [existing];
  for (const [cf, ct] of cuts) {
    const next: [number, number][] = [];
    for (const [f, t] of parts) {
      if (ct < f || cf > t) {
        next.push([f, t]);
        continue;
      }
      if (cf > f) next.push([f, cf - 1]);
      if (ct < t) next.push([ct + 1, t]);
    }
    parts = next;
  }
  return parts;
}

function describeAssignment(a: Coverage & { shift_id?: string | null; is_week_off?: boolean }, shifts: Map<string, Shift>): string {
  const type = effectiveType(a);
  const [f, t] = coverageWindow(a as ShiftAssignment);
  const when = a.specific_date ? a.specific_date : `${f} → ${t ?? 'ongoing'}`;
  const what = a.is_week_off ? 'Weekly off' : a.shift_id ? shifts.get(a.shift_id)?.name ?? 'shift' : 'rotation';
  const day = type === 'WEEKLY' && a.day_of_week !== null ? ` (${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][a.day_of_week]})` : '';
  return `${type.replace('_', ' ').toLowerCase()} ${what}${day}, ${when}`;
}

const PER_USER_TYPES = new Set<string>(['DAILY', 'EXCEPTION', 'DATE_RANGE', 'MONTHLY']);

export async function createAssignments(input: AssignmentInput, actorId: string | null, tenantId = DEFAULT_TENANT_ID) {
  const issues: Issue[] = [];
  const perUser = input.perUser ?? [];
  if (perUser.length > 0) {
    if (!PER_USER_TYPES.has(input.type) || (input.type === 'MONTHLY' && !input.wholeMonth)) {
      issues.push({ message: 'A separate shift per person is available for daily, exception, date-range and whole-month assignments.' });
    }
    if ((input.userIds?.length ?? 0) > 0 || (input.roles?.length ?? 0) > 0) {
      issues.push({ message: 'Send either a shift per person or users / roles, not both.' });
    }
    if (new Set(perUser.map((e) => e.userId)).size !== perUser.length) issues.push({ message: 'Each person can be listed only once.' });
    for (const e of perUser) {
      if (!e.weekOff && !e.shiftId) issues.push({ user_id: e.userId, message: 'Choose a shift or weekly off for each person.' });
    }
    if (issues.length > 0) throw new ValidationError(issues[0]!.message, { details: { issues } });
  }
  // One plan list for everyone, or one per person when shifts differ per person.
  const defaultPlans = perUser.length > 0 ? [] : buildPlans(input, issues);
  const plansByUser = new Map(perUser.map((e) => [e.userId, buildPlans({ ...input, shiftId: e.shiftId ?? null, weekOff: e.weekOff }, issues)]));
  const plansOf = (userId: string): Plan[] => plansByUser.get(userId) ?? defaultPlans;
  const plans = [...defaultPlans, ...[...plansByUser.values()].flat()];
  for (const p of plans) {
    if (p.effective_to && p.effective_to < p.effective_from) issues.push({ message: 'The end date must be on or after the start date.' });
  }
  if (issues.length > 0) throw new ValidationError(issues[0]!.message, { details: { issues } });

  // Targets: explicit users and/or everyone holding the selected roles.
  const people = await repo.listDirectoryUsers(tenantId);
  const byId = new Map(people.map((p) => [p.user_id, p]));
  const targets = new Map<string, DirectoryUser>();
  for (const uid of [...(input.userIds ?? []), ...perUser.map((e) => e.userId)]) {
    const person = byId.get(uid);
    if (!person) issues.push({ user_id: uid, message: 'User not found in this hospital.' });
    else if (!isActivePerson(person)) issues.push({ user_id: uid, user_name: person.name, message: `${person.name} is inactive.` });
    else targets.set(uid, person);
  }
  if (input.roles && input.roles.length > 0) {
    const wanted = new Set(input.roles.map(norm));
    const matched = people.filter(
      (p) => wanted.has(norm(p.role)) && isActivePerson(p) && (!input.branchId || p.branch_id === input.branchId)
    );
    if (matched.length === 0) issues.push({ message: 'No active users hold the selected role(s).' });
    for (const p of matched) targets.set(p.user_id, p);
  }
  if (targets.size === 0 && issues.length === 0) issues.push({ message: 'Choose at least one user or role.' });
  if (issues.length > 0) throw new ValidationError(issues[0]!.message, { details: { issues } });

  // Shifts used by the plan must exist in this tenant, be active, and suit each user.
  const shiftIds = new Set<string>();
  for (const p of plans) {
    if (p.shift_id) shiftIds.add(p.shift_id);
    for (const s of p.rotation_pattern?.steps ?? []) if (s.shift_id) shiftIds.add(s.shift_id);
  }
  const shifts = new Map((await repo.listShifts(tenantId)).map((s) => [s.id, s]));
  for (const sid of shiftIds) {
    const s = shifts.get(sid);
    if (!s) issues.push({ message: 'Selected shift does not exist.' });
    else if (!s.is_active) issues.push({ message: `Shift "${s.name}" is inactive.` });
  }
  if (issues.length > 0) throw new ValidationError(issues[0]!.message, { details: { issues } });

  for (const person of targets.values()) {
    const own = new Set<string>();
    for (const p of plansOf(person.user_id)) {
      if (p.shift_id) own.add(p.shift_id);
      for (const s of p.rotation_pattern?.steps ?? []) if (s.shift_id) own.add(s.shift_id);
    }
    for (const sid of own) {
      const s = shifts.get(sid)!;
      const roles = (s.applicable_roles ?? []).map(norm);
      if (roles.length > 0 && !roles.includes(norm(person.role))) {
        issues.push({ user_id: person.user_id, user_name: person.name, message: `"${s.name}" is not available for the ${person.role} role.` });
      }
      if (s.branch_id && person.branch_id && s.branch_id !== person.branch_id) {
        issues.push({
          user_id: person.user_id,
          user_name: person.name,
          message: `"${s.name}" belongs to ${s.branch_name ?? 'another branch'}, but ${person.name} works at ${person.branch_name ?? 'a different branch'}.`,
        });
      }
    }
  }
  if (issues.length > 0) throw new ValidationError(issues[0]!.message, { details: { issues } });

  const batchId = randomUUID();
  const rows: repo.AssignmentWrite[] = [];
  for (const person of targets.values()) {
    for (const p of plansOf(person.user_id)) {
      rows.push({
        ...p,
        user_id: person.user_id,
        user_type: person.user_type,
        user_role: person.role,
        batch_id: batchId,
        notes: input.notes ?? null,
        approval_status: 'APPROVED',
      });
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await repo.lockActiveAssignments(client, tenantId, [...targets.keys()]);
    const conflicts: { assignment_id: string; user_id: string; user_name: string; existing: string; incoming: string }[] = [];
    const cutsByExisting = new Map<string, { e: ShiftAssignment; cuts: [number, number][] }>();
    for (const row of rows) {
      for (const e of existing) {
        if (e.user_id !== row.user_id || !coveragesOverlap(e, row)) continue;
        conflicts.push({
          assignment_id: e.id,
          user_id: row.user_id,
          user_name: targets.get(row.user_id)?.name ?? '',
          existing: describeAssignment(e, shifts),
          incoming: describeAssignment(row, shifts),
        });
        const entry = cutsByExisting.get(e.id) ?? { e, cuts: [] };
        entry.cuts.push(winNum(row));
        cutsByExisting.set(e.id, entry);
      }
    }

    if (input.dryRun) {
      await client.query('ROLLBACK');
      return { dryRun: true, users: targets.size, assignments: rows.length, conflicts };
    }
    if (conflicts.length > 0 && !input.replaceExisting) {
      // Rolled back by the catch below.
      throw new ConflictError(
        `${conflicts.length} existing assignment(s) overlap this one. Review them or choose to replace them.`,
        { details: { conflicts } }
      );
    }

    // Replace: cancel each overlapped assignment and keep the parts of it the
    // new assignment does not cover (same shift, rotation anchor and batch).
    let replaced = 0;
    for (const { e, cuts } of cutsByExisting.values()) {
      await repo.cancelAssignment(client, tenantId, e.id, actorId, `Replaced by assignment batch ${batchId}`);
      replaced++;
      if (e.specific_date) continue;
      const keep = remainingWindows(winNum(e), cuts).filter(([f, t]) => {
        if (e.day_of_week === null) return true;
        if (t - f >= 6) return true;
        for (let n = f; n <= t; n++) if ((n + 4) % 7 === e.day_of_week) return true;
        return false;
      });
      if (keep.length > 0) {
        await repo.insertAssignments(
          client,
          tenantId,
          keep.map(([f, t]) => ({
            user_id: e.user_id,
            user_type: e.user_type,
            user_role: e.user_role,
            shift_id: e.shift_id,
            assignment_type: effectiveType(e),
            day_of_week: e.day_of_week,
            specific_date: null,
            effective_from: new Date(f * 86_400_000).toISOString().slice(0, 10),
            effective_to: t === END ? null : new Date(t * 86_400_000).toISOString().slice(0, 10),
            is_week_off: e.is_week_off,
            rotation_pattern: e.rotation_pattern
              ? { anchor: e.rotation_pattern.anchor || e.effective_from, steps: e.rotation_pattern.steps }
              : null,
            batch_id: e.batch_id ?? randomUUID(),
            notes: e.notes,
            approval_status: e.approval_status || 'APPROVED',
          })),
          e.assigned_by
        );
      }
    }

    const created = await repo.insertAssignments(client, tenantId, rows, actorId);
    await client.query('COMMIT');
    return { dryRun: false, batchId, users: targets.size, assignments: created, replaced, conflicts };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function updateAssignment(
  id: string,
  data: { effectiveTo?: string | null | undefined; notes?: string | null | undefined },
  tenantId = DEFAULT_TENANT_ID
) {
  const a = await repo.getAssignment(tenantId, id);
  if (!a) throw new NotFoundError('Shift assignment');
  if (a.status !== 'ACTIVE') throw new ValidationError('A cancelled assignment cannot be edited.');
  if (a.specific_date && data.effectiveTo !== undefined) {
    throw new ValidationError('A single-date assignment has no end date. Cancel it and assign again instead.');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const active = await repo.lockActiveAssignments(client, tenantId, [a.user_id]);
    // As it is now, under the lock: it may have been edited or cancelled meanwhile.
    const current = active.find((x) => x.id === id);
    if (!current) throw new ValidationError('A cancelled assignment cannot be edited.');
    const effectiveTo = data.effectiveTo === undefined ? current.effective_to : data.effectiveTo;
    if (effectiveTo && effectiveTo < current.effective_from) {
      throw new ValidationError('The end date must be on or after the start date.');
    }

    // Only the added days can create a new overlap; they follow the same rules as a new assignment.
    if (current.effective_to && (effectiveTo === null || effectiveTo > current.effective_to)) {
      const added = { ...current, effective_from: addDays(current.effective_to, 1), effective_to: effectiveTo };
      const overlapping = active.filter((x) => x.id !== id && coveragesOverlap(x, added));
      if (overlapping.length > 0) {
        const shifts = new Map((await repo.listShifts(tenantId)).map((s) => [s.id, s]));
        const conflicts = overlapping.map((x) => ({
          assignment_id: x.id,
          user_id: x.user_id,
          existing: describeAssignment(x, shifts),
          incoming: describeAssignment({ ...current, effective_to: effectiveTo }, shifts),
        }));
        const more = conflicts.length > 1 ? ` and ${conflicts.length - 1} more` : '';
        throw new ConflictError(
          `This end date would overlap another assignment of this person: ${conflicts[0]!.existing}${more}. Choose an earlier end date, or cancel the other assignment first.`,
          { details: { conflicts } }
        );
      }
    }

    await repo.setAssignmentEnd(client, tenantId, id, effectiveTo, data.notes ?? null);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  return repo.getAssignment(tenantId, id);
}

export async function cancelAssignment(id: string, actorId: string | null, reason: string | null, tenantId = DEFAULT_TENANT_ID) {
  const a = await repo.getAssignment(tenantId, id);
  if (!a) throw new NotFoundError('Shift assignment');
  if (a.status !== 'ACTIVE') throw new ValidationError('This assignment is already cancelled.');
  await repo.cancelAssignment(pool, tenantId, id, actorId, reason);
}
