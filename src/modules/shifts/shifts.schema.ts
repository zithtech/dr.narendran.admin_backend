import { z } from 'zod';

import { ASSIGNMENT_TYPES, SHIFT_CATEGORIES } from './shifts.types.js';

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const time = z.string().trim().regex(TIME_RE, 'Use a 24-hour time (HH:MM)');
const date = z.string().trim().regex(DATE_RE, 'Use a date in YYYY-MM-DD format');
const id = z.string().trim().min(1).max(64);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

export const shiftInputSchema = z.object({
  name: z.string().trim().min(2, 'Shift name must be at least 2 characters').max(100, 'Shift name cannot exceed 100 characters'),
  code: z
    .string()
    .trim()
    .min(2, 'Shift code must be at least 2 characters')
    .max(30, 'Shift code cannot exceed 30 characters')
    .regex(/^[A-Za-z0-9_-]+$/, 'Shift code can only contain letters, numbers, "-" and "_"'),
  category: z.enum(SHIFT_CATEGORIES),
  description: optionalText(500),
  startTime: time,
  endTime: time,
  breakMinutes: z.coerce.number().int().min(0).max(600).default(0),
  gracePeriodMinutes: z.coerce.number().int().min(0).max(240).default(15),
  applicableRoles: z.array(z.string().trim().min(1).max(150)).max(100).default([]),
  department: optionalText(150),
  branchId: id.nullish().transform((v) => v ?? null),
  colorCode: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/, 'Use a hex colour like #2563eb')
    .default('#2563eb'),
  isActive: z.boolean().default(true),
});
export type ShiftInput = z.infer<typeof shiftInputSchema>;

/** One slot of a weekly / monthly / rotational plan: a shift, or a weekly off. */
const slot = {
  shiftId: id.nullish(),
  weekOff: z.boolean().optional(),
};

export const assignmentInputSchema = z.object({
  type: z.enum(ASSIGNMENT_TYPES),
  /** Individual or multiple users ... */
  userIds: z.array(id).max(500).optional(),
  /** ... and / or everyone holding these roles (optionally within one branch). */
  roles: z.array(z.string().trim().min(1).max(150)).max(50).optional(),
  branchId: id.nullish(),
  /**
   * A separate shift (or weekly off) per person, e.g. each doctor of a role on
   * their own shift. Only for single-slot types: DAILY, EXCEPTION, DATE_RANGE
   * and whole-month MONTHLY. Replaces userIds / roles and the top-level slot.
   */
  perUser: z
    .array(z.object({ userId: id, ...slot }))
    .max(500)
    .optional(),
  // DAILY / EXCEPTION
  date: date.optional(),
  ...slot,
  // WEEKLY / DATE_RANGE / ROTATIONAL / whole-month MONTHLY
  effectiveFrom: date.optional(),
  effectiveTo: date.nullish(),
  weekdays: z
    .array(z.object({ day: z.number().int().min(0).max(6), ...slot }))
    .max(7)
    .optional(),
  // MONTHLY
  month: z
    .string()
    .trim()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month in YYYY-MM format')
    .optional(),
  wholeMonth: z.boolean().optional(),
  entries: z
    .array(z.object({ date, ...slot }))
    .max(62)
    .optional(),
  // ROTATIONAL
  rotation: z
    .array(z.object({ days: z.number().int().min(1).max(31), ...slot }))
    .max(14)
    .optional(),
  notes: optionalText(500),
  /** Replace overlapping assignments of the same priority instead of failing. */
  replaceExisting: z.boolean().optional(),
  /** Validate and report conflicts without saving. */
  dryRun: z.boolean().optional(),
});
export type AssignmentInput = z.infer<typeof assignmentInputSchema>;

export const assignmentUpdateSchema = z.object({
  effectiveTo: date.nullish(),
  notes: optionalText(500),
});

export const cancelAssignmentSchema = z.object({
  reason: optionalText(500),
});
