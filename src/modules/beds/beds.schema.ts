import { z } from 'zod';

import { optionalText } from '@/modules/rooms/rooms.schema.js';

export const BED_TYPES = ['General', 'ICU', 'Private'] as const;
export const BED_STATUSES = ['Available', 'Occupied', 'Maintenance', 'Inactive'] as const;

export const bedSchema = z.object({
  room_id: z.uuid('Please select a room'),
  bed_number: z
    .string('Bed number is required')
    .trim()
    .min(1, 'Bed number is required')
    .max(50, 'Bed number cannot exceed 50 characters'),
  bed_type: z
    .enum(BED_TYPES, 'Please select a valid bed type')
    .nullish()
    .transform((v) => v ?? null),
  description: optionalText('Description', 1000),
  status: z.enum(BED_STATUSES, 'Please select a valid status').default('Available'),
});

export const bedFilterSchema = z.object({
  branch_id: z.uuid('Invalid branch').optional(),
  room_id: z.uuid('Invalid room').optional(),
  status: z.enum(BED_STATUSES, 'Invalid status').optional(),
  /** Only beds that can be booked now: Available, in an active room. */
  bookable: z.enum(['true', 'false']).optional(),
  search: z.string().trim().max(100).optional(),
});

export type BedInput = z.infer<typeof bedSchema>;
export type BedFilters = z.infer<typeof bedFilterSchema>;
export type BedStatus = (typeof BED_STATUSES)[number];
