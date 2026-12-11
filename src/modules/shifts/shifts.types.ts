/** Shift categories shown in Shift Management (stored in attendance_shifts.shift_type). */
export const SHIFT_CATEGORIES = ['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'CUSTOM'] as const;
export type ShiftCategory = (typeof SHIFT_CATEGORIES)[number];

/**
 * Assignment kinds, stored in user_shift_assignments.assignment_type.
 * EXCEPTION is an approved one-day override.
 */
export const ASSIGNMENT_TYPES = ['DAILY', 'EXCEPTION', 'MONTHLY', 'DATE_RANGE', 'WEEKLY', 'ROTATIONAL'] as const;
export type AssignmentType = (typeof ASSIGNMENT_TYPES)[number];

export type ShiftResolutionStatus = 'ASSIGNED' | 'WEEK_OFF' | 'UNASSIGNED';

export interface Shift {
  id: string;
  tenant_id: string;
  hospital_id: string | null;
  branch_id: string | null;
  branch_name?: string | null;
  name: string;
  code: string;
  /** Category (MORNING, ...). Legacy rows may hold REGULAR / NIGHT. */
  shift_type: string;
  description: string | null;
  start_time: string;
  end_time: string;
  break_minutes: number;
  grace_period_minutes: number;
  applicable_roles: string[] | null;
  department: string | null;
  color_code: string;
  is_active: boolean;
  created_at?: string;
  updated_at?: string;
  /** Computed. */
  crosses_midnight?: boolean;
  duration_minutes?: number;
  working_minutes?: number;
  active_assignments?: number;
}

export interface RotationStep {
  shift_id: string | null;
  days: number;
}

/** Stored in user_shift_assignments.rotation_pattern. `anchor` is day 1 of the cycle. */
export interface RotationPattern {
  anchor: string;
  steps: RotationStep[];
}

export interface ShiftAssignment {
  id: string;
  tenant_id: string;
  user_id: string;
  shift_id: string | null;
  user_type: string;
  user_role: string | null;
  assignment_type: AssignmentType | null;
  day_of_week: number | null;
  specific_date: string | null;
  effective_from: string;
  effective_to: string | null;
  is_week_off: boolean;
  rotation_pattern: RotationPattern | null;
  batch_id: string | null;
  status: 'ACTIVE' | 'CANCELLED';
  approval_status: string;
  notes: string | null;
  assigned_by: string | null;
  cancelled_by: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  created_at: string;
  updated_at?: string;
}

export interface ResolvedShift {
  date: string;
  status: ShiftResolutionStatus;
  shift: Shift | null;
  assignment: ShiftAssignment | null;
  /** Which rule decided it (DAILY, WEEKLY, ...). */
  source: AssignmentType | null;
  /** More than one assignment of the winning priority disagreed. */
  conflict: boolean;
}

/** A person shifts can be assigned to, built from the existing user tables. */
export interface DirectoryUser {
  user_id: string;
  doctor_id: string | null;
  staff_id: string | null;
  name: string;
  role: string;
  user_type: 'DOCTOR' | 'STAFF' | 'ADMIN';
  department: string | null;
  branch_id: string | null;
  branch_name: string | null;
  hospital_id: string | null;
  status: string;
  email: string | null;
}
