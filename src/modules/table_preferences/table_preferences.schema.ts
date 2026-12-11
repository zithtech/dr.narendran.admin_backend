import {z} from 'zod';

/* Generous for a real table (the widest has about 20 columns), small enough
   that nobody can use this endpoint to store arbitrary data. */
const MAX_COLUMNS = 100;

const columnId = z
  .string()
  .min(1, 'Column id is required.')
  .max(64, 'Column id is too long.');

const columnIdList = z.array(columnId).max(MAX_COLUMNS, 'Too many columns.');

export const tableKeyParamsSchema = z.object({
  tableKey: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,63}$/, 'That table name is not valid.'),
});

export const tablePreferencesSchema = z.strictObject({
  /** Columns the user explicitly showed (true) or hid (false). */
  columns: z
    .record(columnId, z.boolean())
    .refine(columns => Object.keys(columns).length <= MAX_COLUMNS, {
      message: 'Too many columns.',
    }),
  order: columnIdList,
  pinned: columnIdList,
  density: z.enum(['compact', 'standard', 'roomy']),
});

export type TablePreferences = z.output<typeof tablePreferencesSchema>;
