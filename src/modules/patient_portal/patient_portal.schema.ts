import { z } from 'zod';

export const getPatientDoctorsQuerySchema = z.object({
  search: z.string().trim().max(150).optional(),
  speciality: z.string().trim().max(150).optional(),
  clinic: z.string().trim().max(150).optional(),
});

export const getPatientDoctorSlotsQuerySchema = z.object({
  startDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'startDate must be YYYY-MM-DD')
    .optional(),
  days: z.coerce.number().int().min(1).max(30).optional().default(7),
  locationId: z.string().trim().max(100).optional(),
});

export const bookPatientAppointmentSchema = z.object({
  doctorId: z.string().uuid('Valid doctor ID is required'),
  slotId: z.string().trim().min(1, 'Please select an available time slot'),
  purpose: z
    .string()
    .trim()
    .min(1, 'Consultation purpose is required')
    .max(255, 'Purpose cannot exceed 255 characters'),
  patientNote: z
    .string()
    .trim()
    .max(500, 'Notes must be under 500 characters')
    .optional()
    .nullable(),
});

export const cancelPatientAppointmentSchema = z.object({
  reason: z.string().trim().max(300, 'Reason cannot exceed 300 characters').optional(),
});

export const reschedulePatientAppointmentSchema = z.object({
  newSlotId: z.string().trim().min(1, 'Please select a new available time slot'),
  reason: z.string().trim().max(300, 'Reason cannot exceed 300 characters').optional(),
});

export const getPatientPrescriptionsQuerySchema = z.object({
  search: z.string().trim().max(150).optional(),
  status: z.enum(['active', 'completed', 'expired', 'cancelled']).optional(),
});

export type BookPatientAppointmentInput = z.infer<typeof bookPatientAppointmentSchema>;
export type CancelPatientAppointmentInput = z.infer<typeof cancelPatientAppointmentSchema>;
export type ReschedulePatientAppointmentInput = z.infer<typeof reschedulePatientAppointmentSchema>;

