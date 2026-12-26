import { z } from 'zod';

export const ROOM_TYPES = ['General', 'Private', 'ICU', 'Isolation'] as const;
export const ROOM_STATUSES = ['Active', 'Inactive'] as const;

/** Largest room capacity, and largest number of rows or columns in a bed layout. */
export const MAX_ROOM_CAPACITY = 500;
export const MAX_LAYOUT_SIZE = 50;

/** Optional free text: trimmed, with blank stored as null. */
export function optionalText(label: string, max: number) {
  return z
    .string()
    .trim()
    .max(max, `${label} cannot exceed ${max} characters`)
    .nullish()
    .transform((v) => v || null);
}

/** Required free text, trimmed. */
export function requiredText(label: string, max: number) {
  return z
    .string(`${label} is required`)
    .trim()
    .min(1, `${label} is required`)
    .max(max, `${label} cannot exceed ${max} characters`);
}

/** A whole number in a range; numeric strings from forms are accepted. */
export function wholeNumber(label: string, min: number, max: number) {
  return z.coerce
    .number(`${label} is required`)
    .int(`${label} must be a whole number`)
    .min(min, `${label} must be at least ${min}`)
    .max(max, `${label} cannot be more than ${max}`);
}

/**
 * How many beds each room type holds. A private room is one bed on a 1 × 1 layout; every
 * room's layout has exactly one position per bed of its capacity.
 */
export const ROOM_TYPE_RULES: Record<
  (typeof ROOM_TYPES)[number],
  { minCapacity: number; maxCapacity: number }
> = {
  General: { minCapacity: 1, maxCapacity: MAX_ROOM_CAPACITY },
  Private: { minCapacity: 1, maxCapacity: 1 },
  ICU: { minCapacity: 1, maxCapacity: 20 },
  Isolation: { minCapacity: 1, maxCapacity: 10 },
};

export const idSchema = z.uuid('Invalid ID');

export const roomSchema = z
  .object({
    /** Checked against the branch, which is what links a room to its hospital. */
    hospital_id: z.uuid('Please select a hospital'),
    branch_id: z.uuid('Please select a branch'),
    ward_id: z.uuid('Please select a ward'),
    room_number: requiredText('Room number', 50),
    room_name: optionalText('Room name', 100),
    room_type: z.enum(ROOM_TYPES, 'Please select a room type'),
    floor: requiredText('Floor', 50),
    capacity: wholeNumber('Room capacity', 1, MAX_ROOM_CAPACITY),
    layout_rows: wholeNumber('Rows', 1, MAX_LAYOUT_SIZE),
    layout_columns: wholeNumber('Columns', 1, MAX_LAYOUT_SIZE),
    status: z.enum(ROOM_STATUSES, 'Please select a valid status').default('Active'),
    /**
     * Kept for rooms that have one. Left out, an update keeps the room's description
     * (undefined here); blank clears it.
     */
    description: z
      .string()
      .trim()
      .max(1000, 'Description cannot exceed 1000 characters')
      .nullish()
      .transform((v) => (v === undefined ? undefined : v || null)),
  })
  .superRefine((room, ctx) => {
    const rule = ROOM_TYPE_RULES[room.room_type];
    const kind = `${/^[AEIOU]/.test(room.room_type) ? 'An' : 'A'} ${room.room_type} room`;
    if (room.capacity < rule.minCapacity || room.capacity > rule.maxCapacity) {
      ctx.addIssue({
        code: 'custom',
        path: ['capacity'],
        message:
          rule.minCapacity === rule.maxCapacity
            ? `${kind} holds exactly ${rule.maxCapacity} bed.`
            : `${kind} holds ${rule.minCapacity} to ${rule.maxCapacity} beds.`,
      });
    }
    if (room.layout_rows * room.layout_columns !== room.capacity) {
      ctx.addIssue({
        code: 'custom',
        path: ['layout_columns'],
        message: `The bed layout must have exactly as many positions (rows × columns) as the room capacity (${room.capacity}).`,
      });
    }
  });

export const branchFilterSchema = z.object({
  hospital_id: z.uuid('Invalid hospital').optional(),
  /** Also list inactive branches that still have admitted patients. */
  with_open_admissions: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

export const roomFilterSchema = z.object({
  branch_id: z.uuid('Invalid branch').optional(),
  ward_id: z.uuid('Invalid ward').optional(),
  room_type: z.enum(ROOM_TYPES, 'Invalid room type').optional(),
  status: z.enum(ROOM_STATUSES, 'Invalid status').optional(),
  search: z.string().trim().max(100).optional(),
});

export type RoomInput = z.infer<typeof roomSchema>;
export type RoomFilters = z.infer<typeof roomFilterSchema>;
