import { z } from 'zod';

import { optionalText } from '@/modules/rooms/rooms.schema.js';

export const BOOKING_STATUSES = ['Active', 'Discharged', 'Cancelled'] as const;

const admissionDate = z.iso.datetime({
  offset: true,
  error: 'Please enter a valid admission date',
});

export const createBookingSchema = z.object({
  patient_id: z.uuid('Please select a patient'),
  branch_id: z.uuid('Please select a branch'),
  room_id: z.uuid('Please select a room'),
  bed_id: z.uuid('Please select a bed'),
  admission_date: admissionDate,
  remarks: optionalText('Remarks', 1000),
});

/** The patient and bed of a booking are fixed; cancel it and book again to change them. */
export const updateBookingSchema = createBookingSchema.pick({
  admission_date: true,
  remarks: true,
});

export const bookingFilterSchema = z.object({
  branch_id: z.uuid('Invalid branch').optional(),
  patient_id: z.uuid('Invalid patient').optional(),
  room_id: z.uuid('Invalid room').optional(),
  bed_id: z.uuid('Invalid bed').optional(),
  booking_status: z.enum(BOOKING_STATUSES, 'Invalid booking status').optional(),
  search: z.string().trim().max(100).optional(),
});

export const bookingPatientsSchema = z.object({ branch_id: z.uuid('Please select a branch') });

export type CreateBookingInput = z.infer<typeof createBookingSchema>;
export type UpdateBookingInput = z.infer<typeof updateBookingSchema>;
export type BookingFilters = z.infer<typeof bookingFilterSchema>;
export type BookingStatus = (typeof BOOKING_STATUSES)[number];
