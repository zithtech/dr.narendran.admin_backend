import { z } from 'zod';

export const ROOM_TYPES = ['General', 'Private', 'ICU'] as const;
export const ROOM_STATUSES = ['Active', 'Inactive'] as const;

/** Optional free text: trimmed, with blank stored as null. */
export function optionalText(label: string, max: number) {
  return z
    .string()
    .trim()
    .max(max, `${label} cannot exceed ${max} characters`)
    .nullish()
    .transform((v) => v || null);
}

export const idSchema = z.uuid('Invalid ID');

export const roomSchema = z.object({
  /** Checked against the branch, which is what links a room to its hospital. */
  hospital_id: z.uuid('Please select a hospital'),
  branch_id: z.uuid('Please select a branch'),
  room_number: z
    .string('Room number is required')
    .trim()
    .min(1, 'Room number is required')
    .max(50, 'Room number cannot exceed 50 characters'),
  room_name: optionalText('Room name', 100),
  room_type: z.enum(ROOM_TYPES, 'Please select a room type'),
  floor: optionalText('Floor', 50),
  description: optionalText('Description', 1000),
  status: z.enum(ROOM_STATUSES, 'Please select a valid status').default('Active'),
});

export const branchFilterSchema = z.object({
  hospital_id: z.uuid('Invalid hospital').optional(),
});

export const roomFilterSchema = z.object({
  branch_id: z.uuid('Invalid branch').optional(),
  room_type: z.enum(ROOM_TYPES, 'Invalid room type').optional(),
  status: z.enum(ROOM_STATUSES, 'Invalid status').optional(),
  search: z.string().trim().max(100).optional(),
});

export type RoomInput = z.infer<typeof roomSchema>;
export type RoomFilters = z.infer<typeof roomFilterSchema>;
