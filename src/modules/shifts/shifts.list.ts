import { countDistinct, countWhere, type PagedArraySpec, type PagedListSpec, textSort } from '@/shared/index.js';

import { DIRECTORY_USERS_SQL } from './shifts.repository.js';
import { effectiveType, normalizeAssignment } from './shifts.resolver.js';
import type { listAssignmentHistory, listPeople } from './shifts.service.js';
import type { Shift } from './shifts.types.js';

const countOf = <T>(rows: T[], matches: (row: T) => boolean) => rows.filter(matches).length;
const distinct = (values: string[]) => new Set(values.map((v) => v.trim().toLowerCase())).size;

/** The Shifts tab. */
export const shiftListSpec: PagedArraySpec<Shift> = {
  search: (s) => [
    s.name,
    s.code,
    s.description,
    s.department,
    s.branch_name,
    ...(s.applicable_roles ?? []),
  ],
  facets: {
    category: (s) => s.shift_type,
    branch: (s) => s.branch_name ?? 'All branches',
    status: (s) => (s.is_active ? 'ACTIVE' : 'INACTIVE'),
  },
  date: (s) => s.created_at,
  sorts: {
    name: (s) => s.name.toLowerCase(),
    code: (s) => s.code,
    timing: (s) => s.start_time,
    assignments: (s) => s.active_assignments ?? 0,
    status: (s) => (s.is_active ? 'ACTIVE' : 'INACTIVE'),
  },
  stats: (shifts) => {
    const uses = (s: Shift) => s.active_assignments ?? 0;
    const active = shifts.filter((s) => s.is_active);
    const timed = active.map((s) => s.working_minutes ?? 0).filter((m) => m > 0);
    return {
      overnight: countOf(active, (s) => s.crosses_midnight === true),
      averageMinutes: timed.length
        ? Math.round(timed.reduce((sum, m) => sum + m, 0) / timed.length)
        : 0,
      assignments: shifts.reduce((sum, s) => sum + uses(s), 0),
      inUse: countOf(shifts, (s) => uses(s) > 0),
      unused: countOf(active, (s) => uses(s) === 0),
    };
  },
};

export type PersonToday = Awaited<ReturnType<typeof listPeople>>['users'][number];

/** The shift of the day as the table names it. */
export const shiftTodayLabel = ({ today }: Pick<PersonToday, 'today'>): string =>
  today.shift?.name ?? (today.status === 'WEEK_OFF' ? 'Weekly off' : 'Unassigned');

/** The Assignments tab: everyone with the shift of one day. */
export const peopleListSpec: PagedArraySpec<PersonToday> = {
  search: (p) => [p.name, p.email, p.role, p.department, p.branch_name, shiftTodayLabel(p)],
  facets: {
    role: (p) => p.role,
    department: (p) => p.department,
    branch: (p) => p.branch_name,
    shift: (p) => p.today.shift?.name,
  },
  sorts: {
    name: (p) => p.name.toLowerCase(),
    role: (p) => p.role ?? '',
    department: (p) => p.department ?? '',
    branch_name: (p) => p.branch_name ?? '',
    shift: shiftTodayLabel,
  },
  // Inactive people cannot work a shift, so they only stand in their own tab.
  tabs: {
    ACTIVE: (p) => p.active,
    ASSIGNED: (p) => p.active && p.today.status === 'ASSIGNED',
    UNASSIGNED: (p) => p.active && p.today.status === 'UNASSIGNED',
    WEEK_OFF: (p) => p.active && p.today.status === 'WEEK_OFF',
    CONFLICT: (p) => p.active && p.today.conflict,
    INACTIVE: (p) => !p.active,
  },
};

export type AssignmentRecord = Awaited<ReturnType<typeof listAssignmentHistory>>[number];

// Like effectiveType: an empty type is read by the row's shape, as a missing one is.
const TYPE = `COALESCE(NULLIF(r.assignment_type, ''), CASE WHEN r.specific_date IS NOT NULL THEN 'DAILY'
  WHEN r.day_of_week IS NOT NULL THEN 'WEEKLY' ELSE 'DATE_RANGE' END)`;
const ROLE = 'COALESCE(r.user_role, r.directory_role)';
const ACTIVE = "r.status = 'ACTIVE'";

/**
 * The History tab, filtered, counted and paged in SQL. $1 is the tenant. The rows
 * carry what listAssignmentHistory adds: names from the directory, the effective type.
 * `directory_role` has no leading "_": runPagedList drops such columns before
 * toAssignmentRecords, which falls back to it, sees the rows.
 */
export const assignmentListSpec = (tenantId: string): PagedListSpec => ({
  base: `
    WITH directory AS (${DIRECTORY_USERS_SQL})
    SELECT a.*, s.name AS shift_name, s.code AS shift_code, s.color_code,
           COALESCE(u.name, 'Unknown user') AS user_name, u.role AS directory_role,
           u.branch_name, ab.name AS assigned_by_name, cb.name AS cancelled_by_name
    FROM user_shift_assignments a
    LEFT JOIN attendance_shifts s ON s.id = a.shift_id
    LEFT JOIN directory u ON u.user_id = a.user_id::text
    LEFT JOIN directory ab ON ab.user_id = a.assigned_by::text
    LEFT JOIN directory cb ON cb.user_id = a.cancelled_by::text
    WHERE a.tenant_id::text = $1`,
  params: [tenantId],
  search: ['r.user_name', ROLE, 'r.shift_name', 'r.shift_code', 'r.notes', 'r.assigned_by_name'],
  facets: {
    type: TYPE,
    role: `COALESCE(${ROLE}, 'No role')`,
    shift: "CASE WHEN r.is_week_off THEN 'Weekly off' ELSE COALESCE(r.shift_name, 'Rotation') END",
    status: 'r.status',
  },
  date: 'r.created_at',
  sorts: {
    user_name: textSort('r.user_name'),
    assignment_type: TYPE,
    period: 'r.effective_from',
    status: 'r.status',
    activity: 'COALESCE(r.cancelled_at, r.created_at)',
  },
  orderBy: 'r.created_at DESC',
  key: 'r.id',
  stats: {
    people: countDistinct('r.user_id'),
    ongoing: countWhere(`${ACTIVE} AND r.specific_date IS NULL AND r.effective_to IS NULL`),
    weekOff: countWhere(`${ACTIVE} AND r.is_week_off`),
    thisMonth: countWhere(`to_char(r.created_at AT TIME ZONE {{tz}}::text, 'YYYY-MM')
      = to_char(NOW() AT TIME ZONE {{tz}}::text, 'YYYY-MM')`),
  },
});

/** Turns a page of assignmentListSpec rows into the records listAssignmentHistory returns. */
export function toAssignmentRecords(
  rows: Record<string, unknown>[],
  shiftNames: Map<string, { name: string; code: string | null }>,
): AssignmentRecord[] {
  return rows.map(({ directory_role: directoryRole, ...row }) => {
    const a = normalizeAssignment(row);
    return {
      ...a,
      shift_name: (row['shift_name'] as string | null) ?? null,
      shift_code: (row['shift_code'] as string | null) ?? null,
      color_code: (row['color_code'] as string | null) ?? null,
      assignment_type: effectiveType(a),
      user_name: String(row['user_name']),
      user_role: a.user_role ?? (directoryRole as string | null | undefined) ?? null,
      branch_name: (row['branch_name'] as string | null) ?? null,
      assigned_by_name: (row['assigned_by_name'] as string | null) ?? null,
      cancelled_by_name: (row['cancelled_by_name'] as string | null) ?? null,
      rotation_steps: (a.rotation_pattern?.steps ?? []).map((st) => ({
        ...st,
        shift_name: st.shift_id ? shiftNames.get(st.shift_id)?.name ?? 'Unknown shift' : null,
        shift_code: st.shift_id ? shiftNames.get(st.shift_id)?.code ?? null : null,
      })),
    };
  });
}
