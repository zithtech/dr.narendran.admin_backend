import { z } from 'zod';

import { optionalText, requiredText } from '@/modules/rooms/rooms.schema.js';

/**
 * Requested: waiting for admission (To Admit). Active: in a bed (Admitted).
 * DischargeRequested: discharge started, still in the bed (To Discharge).
 */
export const BOOKING_STATUSES = [
  'Requested',
  'Active',
  'DischargeRequested',
  'Discharged',
  'Cancelled',
] as const;
export const ADMISSION_TYPES = ['Emergency', 'Elective', 'Day Care', 'Referral'] as const;

const dateTime = (label: string) =>
  z.iso.datetime({ offset: true, error: `Please enter a valid ${label}` });

const admissionDetails = {
  admission_date: dateTime('admission date'),
  admission_type: z
    .enum(ADMISSION_TYPES, 'Please select a valid admission type')
    .nullish()
    .transform((v) => v ?? null),
  admission_reason: optionalText('Admission reason', 1000),
  attending_doctor_id: z
    .uuid('Please select a valid doctor')
    .nullish()
    .transform((v) => v ?? null),
  department: optionalText('Department', 150),
  remarks: optionalText('Remarks', 1000),
};

const bedChoice = {
  room_id: z.uuid('Please select a room'),
  bed_id: z.uuid('Please select a bed'),
};

/**
 * mode 'admit' (the default, as before) puts the patient in a bed now;
 * mode 'request' adds them to the To Admit list without a bed.
 */
export const createBookingSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('admit'),
    patient_id: z.uuid('Please select a patient'),
    branch_id: z.uuid('Please select a branch'),
    ...bedChoice,
    ...admissionDetails,
  }),
  z.object({
    mode: z.literal('request'),
    patient_id: z.uuid('Please select a patient'),
    branch_id: z.uuid('Please select a branch'),
    ...admissionDetails,
  }),
]);

/** Accepts the old payload, which had no mode, as an admission. */
export const createBookingInput = z.preprocess(
  (body) =>
    body && typeof body === 'object' && !('mode' in body) ? { ...body, mode: 'admit' } : body,
  createBookingSchema,
);

/**
 * Corrects an open admission. The branch is fixed.
 * - `patient_id`: corrects the patient, e.g. the wrong one was chosen.
 * - `room_id` + `bed_id`: for a patient on the To Admit list, admits them into that bed;
 *   for an admitted patient, corrects the bed that was recorded (they were never in the
 *   old one), with `bed_change_reason`. Moving a patient is a transfer, not an edit.
 */
export const updateBookingSchema = z
  .object({
    ...admissionDetails,
    patient_id: z.uuid('Please select a patient').optional(),
    room_id: z.uuid('Please select a room').optional(),
    bed_id: z.uuid('Please select a bed').optional(),
    bed_change_reason: optionalText('Reason for the bed change', 1000),
  })
  .refine((d) => (d.room_id === undefined) === (d.bed_id === undefined), {
    message: 'Please select both a room and a bed',
    path: ['bed_id'],
  });

/** Puts a patient from the To Admit list in a bed. */
export const admitSchema = z.object({
  ...bedChoice,
  admission_date: dateTime('admission date'),
});

export const transferSchema = z.object({
  ...bedChoice,
  reason: requiredText('Transfer reason', 1000),
});

export const dischargeRequestSchema = z.object({
  planned_date: dateTime('planned discharge date'),
  reason: requiredText('Discharge reason', 1000),
});

export const dischargeSchema = z
  .object({ notes: optionalText('Discharge notes', 1000) })
  .default({ notes: null });

export const cancelSchema = z.object({
  reason: requiredText('Cancellation reason', 1000),
});

export const bookingFilterSchema = z.object({
  branch_id: z.uuid('Invalid branch').optional(),
  ward_id: z.uuid('Invalid ward').optional(),
  patient_id: z.uuid('Invalid patient').optional(),
  room_id: z.uuid('Invalid room').optional(),
  bed_id: z.uuid('Invalid bed').optional(),
  booking_status: z.enum(BOOKING_STATUSES, 'Invalid booking status').optional(),
  search: z.string().trim().max(100).optional(),
});

export const bookingPatientsSchema = z.object({
  branch_id: z.uuid('Please select a branch'),
});

export type CreateBookingInput = z.infer<typeof createBookingSchema>;
export type UpdateBookingInput = z.infer<typeof updateBookingSchema>;
export type AdmitInput = z.infer<typeof admitSchema>;
export type TransferInput = z.infer<typeof transferSchema>;
export type DischargeRequestInput = z.infer<typeof dischargeRequestSchema>;
export type DischargeInput = z.infer<typeof dischargeSchema>;
export type BookingFilters = z.infer<typeof bookingFilterSchema>;
export type BookingStatus = (typeof BOOKING_STATUSES)[number];
