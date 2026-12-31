import { z } from 'zod';

export const REFERRAL_TARGET_TYPES = ['DOCTOR', 'ALLIANCE_DOCTOR', 'REFERRAL_PARTNER', 'OTHER'] as const;
export const REFERRAL_URGENCIES = ['ROUTINE', 'SOON', 'URGENT'] as const;
export const REFERRAL_STATUSES = ['REFERRED', 'SEEN', 'CANCELLED'] as const;

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-31');

export const createPatientReferralSchema = z
  .object({
    target_type: z.enum(REFERRAL_TARGET_TYPES),
    /** The doctor, alliance doctor or referral partner; not used for OTHER. */
    target_id: z.string().uuid().nullish(),
    /** Required for OTHER; otherwise taken from the linked record when left out. */
    target_name: optionalText(255),
    specialty: optionalText(150),
    reason: z.string().trim().min(1, 'Reason for the referral is required').max(2000),
    urgency: z.enum(REFERRAL_URGENCIES).default('ROUTINE'),
    notes: optionalText(2000),
    prescription_id: z.string().uuid().nullish(),
    referring_doctor_id: z.string().uuid().nullish(),
    referred_on: isoDate.nullish(),
  })
  .superRefine((v, ctx) => {
    if (v.target_type === 'OTHER' && !v.target_name) {
      ctx.addIssue({ code: 'custom', path: ['target_name'], message: 'Name of the doctor or specialist is required' });
    }
    if (v.target_type !== 'OTHER' && !v.target_id) {
      ctx.addIssue({ code: 'custom', path: ['target_id'], message: 'Choose who the patient is referred to' });
    }
  });

export const updatePatientReferralSchema = z
  .object({
    specialty: optionalText(150),
    reason: z.string().trim().min(1, 'Reason for the referral is required').max(2000),
    urgency: z.enum(REFERRAL_URGENCIES),
    notes: optionalText(2000),
    prescription_id: z.string().uuid().nullable(),
    status: z.enum(REFERRAL_STATUSES),
    referred_on: isoDate,
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export type CreatePatientReferralInput = z.infer<typeof createPatientReferralSchema>;
export type UpdatePatientReferralInput = z.infer<typeof updatePatientReferralSchema>;
