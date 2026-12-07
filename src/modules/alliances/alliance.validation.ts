import { z } from 'zod';

/**
 * Field rules shared by the Alliances schemas. They mirror the checks in the admin
 * web app's AllianceDoctorModal / AllianceSettingsDrawer, so a request that bypasses
 * the UI is rejected with the same messages.
 */

/** Trims strings and turns empty strings into null, so optional fields may be cleared. */
const emptyToNull = (v: unknown) => {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  return t === '' ? null : t;
};

export const optionalText = (schema: z.ZodString) =>
  z.preprocess(emptyToNull, schema.nullable().optional());

export const statusSchema = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
  z.enum(['ACTIVE', 'INACTIVE'], { message: 'Status must be ACTIVE or INACTIVE' }),
);

export const taxonomyName = (label: string) =>
  z
    .string({ message: `${label} is required` })
    .trim()
    .min(1, `${label} is required`)
    .min(2, `${label} must be at least 2 characters`)
    .max(100, `${label} cannot exceed 100 characters`)
    .regex(/^[^0-9]*$/, `Numbers are not allowed in ${label.toLowerCase()}`)
    .regex(/^[a-zA-Z\s,()./&'-]+$/, `${label} can only contain letters and standard punctuation`)
    .regex(/[a-zA-Z]/, `${label} must contain letters`);

export const phoneNumber = (label: string) =>
  z
    .string()
    .trim()
    .regex(/^[0-9+\s-]+$/, `${label} can only contain digits, spaces, + and -`)
    .refine((v) => {
      const digits = v.replace(/\D/g, '').length;
      return digits >= 7 && digits <= 15;
    }, `${label} must be between 7 and 15 digits`);

export const placeName = (label: string) =>
  z
    .string()
    .trim()
    .min(2, `${label} must be at least 2 characters`)
    .max(100, `${label} cannot exceed 100 characters`)
    .regex(/^[^0-9]*$/, `Numbers are not allowed in ${label.toLowerCase()}`)
    .regex(/^[a-zA-Z\s.'-]+$/, `${label} can only contain letters, spaces, hyphens, and periods`);

export const addressLine = (label: string) =>
  z
    .string()
    .trim()
    .min(3, `${label} must be at least 3 characters`)
    .max(255, `${label} cannot exceed 255 characters`)
    .regex(/^[a-zA-Z0-9\s,./#&()'-]+$/, `${label} contains invalid characters`)
    .regex(/[a-zA-Z0-9]/, `${label} must contain letters or numbers`);

export const descriptionText = (max: number) =>
  optionalText(z.string().max(max, `Description cannot exceed ${max} characters`));

/** Indian pincodes are 6 digits and never start with 0; other countries 4–10 digits. */
export function pincodeIssue(pincode: string, country?: string | null): string | undefined {
  if (!/^[0-9]+$/.test(pincode)) return 'Pincode must contain only numbers';
  if (country && country.trim().toLowerCase() === 'india') {
    return /^[1-9][0-9]{5}$/.test(pincode)
      ? undefined
      : 'Indian pincode must be exactly 6 digits and cannot start with 0';
  }
  return pincode.length >= 4 && pincode.length <= 10
    ? undefined
    : 'Pincode must be between 4 and 10 digits';
}
