import { z } from 'zod';

import { optionalText, requiredText } from '@/modules/rooms/rooms.schema.js';

export const WARD_STATUSES = ['Active', 'Inactive'] as const;

export const wardSchema = z.object({
  /** Checked against the branch, which is what links a ward to its hospital. */
  hospital_id: z.uuid('Please select a hospital'),
  branch_id: z.uuid('Please select a branch'),
  ward_name: requiredText('Ward name', 100),
  ward_code: requiredText('Ward code', 30).regex(
    /^[A-Za-z0-9][A-Za-z0-9 _/-]*$/,
    'Ward code can use letters, numbers, spaces, - _ and /',
  ),
  description: optionalText('Description', 1000),
  status: z.enum(WARD_STATUSES, 'Please select a valid status').default('Active'),
});

export const wardFilterSchema = z.object({
  branch_id: z.uuid('Invalid branch').optional(),
  status: z.enum(WARD_STATUSES, 'Invalid status').optional(),
  search: z.string().trim().max(100).optional(),
});

export type WardInput = z.infer<typeof wardSchema>;
export type WardFilters = z.infer<typeof wardFilterSchema>;
