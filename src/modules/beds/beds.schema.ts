import { z } from 'zod';

import {
  MAX_LAYOUT_SIZE,
  optionalText,
  requiredText,
  wholeNumber,
} from '@/modules/rooms/rooms.schema.js';

/** Whether the bed is in use. Whether a patient is in it is worked out from admissions. */
export const BED_STATUSES = ['Active', 'Inactive'] as const;
export const BED_OCCUPANCY = ['Available', 'Occupied'] as const;

export const bedSchema = z.object({
  room_id: z.uuid('Please select a room'),
  bed_number: requiredText('Bed number', 50),
  bed_name: optionalText('Bed name', 100),
  bed_type_id: z
    .uuid('Please select a valid bed type')
    .nullish()
    .transform((v) => v ?? null),
  tag_ids: z
    .array(z.uuid('Invalid bed tag'))
    .max(20, 'A bed can have at most 20 tags')
    .default([])
    .transform((ids) => [...new Set(ids)]),
  row_position: wholeNumber('Row', 1, MAX_LAYOUT_SIZE),
  column_position: wholeNumber('Column', 1, MAX_LAYOUT_SIZE),
  description: optionalText('Description', 1000),
  status: z.enum(BED_STATUSES, 'Please select a valid status').default('Active'),
});

export const bedFilterSchema = z.object({
  branch_id: z.uuid('Invalid branch').optional(),
  ward_id: z.uuid('Invalid ward').optional(),
  room_id: z.uuid('Invalid room').optional(),
  status: z.enum(BED_STATUSES, 'Invalid status').optional(),
  occupancy: z.enum(BED_OCCUPANCY, 'Invalid occupancy').optional(),
  bed_type_id: z.uuid('Invalid bed type').optional(),
  tag_id: z.uuid('Invalid bed tag').optional(),
  /** Only beds a new patient can be put in now: active, free, in an active room and ward. */
  bookable: z.enum(['true', 'false']).optional(),
  search: z.string().trim().max(100).optional(),
});

export type BedInput = z.infer<typeof bedSchema>;
export type BedFilters = z.infer<typeof bedFilterSchema>;
export type BedStatus = (typeof BED_STATUSES)[number];
