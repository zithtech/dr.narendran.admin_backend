import { monthIn, type PagedArraySpec } from '@/shared/index.js';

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

const isActive = (a: AssignmentRecord) => a.status === 'ACTIVE';

/** The History tab. */
export const assignmentListSpec: PagedArraySpec<AssignmentRecord> = {
  search: (a) => [
    a.user_name,
    a.user_role,
    a.shift_name,
    a.shift_code,
    a.notes,
    a.assigned_by_name,
  ],
  facets: {
    type: (a) => a.assignment_type,
    role: (a) => a.user_role ?? 'No role',
    shift: (a) => (a.is_week_off ? 'Weekly off' : (a.shift_name ?? 'Rotation')),
    status: (a) => a.status,
  },
  date: (a) => a.created_at,
  sorts: {
    user_name: (a) => a.user_name.toLowerCase(),
    assignment_type: (a) => a.assignment_type ?? '',
    period: (a) => a.effective_from,
    status: (a) => a.status,
    activity: (a) => new Date(a.cancelled_at ?? a.created_at).getTime(),
  },
  stats: (records, tz) => {
    const thisMonth = monthIn(new Date(), tz);
    return {
      people: distinct(records.map((a) => a.user_id)),
      ongoing: countOf(records, (a) => isActive(a) && !a.specific_date && !a.effective_to),
      weekOff: countOf(records, (a) => isActive(a) && a.is_week_off),
      thisMonth: countOf(records, (a) => monthIn(a.created_at, tz) === thisMonth),
    };
  },
};
