import { z } from 'zod';

import {
  addressLine,
  descriptionText,
  optionalText,
  phoneNumber,
  pincodeIssue,
  placeName,
  statusSchema,
  taxonomyName,
} from './alliance.validation.js';

const doctorName = z
  .string({ message: 'Doctor Name is required' })
  .trim()
  .min(1, 'Doctor Name is required')
  .min(2, 'Doctor name must be at least 2 characters')
  .max(100, 'Doctor name cannot exceed 100 characters')
  .regex(/^[^0-9]*$/, 'Numbers are not allowed in doctor name')
  .regex(/^[a-zA-Z\s.-]+$/, 'Doctor name can only contain letters, spaces, hyphens, and periods');

const experienceYears = z.preprocess(
  (v) => (v === '' || v === undefined ? null : v),
  z.coerce
    .number({ message: 'Experience must be a number' })
    .int('Experience must be a whole number')
    .min(0, 'Experience cannot be negative')
    .max(70, 'Experience cannot exceed 70 years')
    .nullable(),
);

const gender = z.preprocess(
  (v) => (typeof v === 'string' ? (v.trim() === '' ? null : v.trim().toUpperCase()) : v),
  z.enum(['MALE', 'FEMALE', 'OTHER'], { message: 'Gender must be Male, Female or Other' }).nullable(),
);

const baseAllianceDoctorSchema = z
  .object({
    name: doctorName,
    category: taxonomyName('Category'),
    specialization: taxonomyName('Specialization'),
    qualification: optionalText(
      z
        .string()
        .min(2, 'Qualification must be at least 2 characters')
        .max(100, 'Qualification cannot exceed 100 characters')
        .regex(/^[^0-9]*$/, 'Numbers are not allowed in qualification')
        .regex(/^[a-zA-Z\s.,/()&-]+$/, 'Qualification can only contain letters and academic punctuation'),
    ),
    experience_years: experienceYears.optional(),
    gender: gender.optional(),
    mobile_number: z.preprocess(
      (v) => (typeof v === 'string' ? v.trim() : v),
      z.string({ message: 'Mobile number is required' }).min(1, 'Mobile number is required'),
    ).pipe(phoneNumber('Mobile number')),
    alternate_mobile_number: optionalText(phoneNumber('Alternate mobile number')),
    email: optionalText(
      z
        .string()
        .max(150, 'Email address cannot exceed 150 characters')
        .regex(/^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/, 'Invalid email address'),
    ),
    address_line_1: optionalText(addressLine('Address line 1')),
    address_line_2: optionalText(addressLine('Address line 2')),
    city: optionalText(placeName('City')),
    district: optionalText(placeName('District')),
    state: optionalText(placeName('State')),
    country: optionalText(placeName('Country')),
    pincode: optionalText(z.string()),
    hospital_clinic_name: optionalText(
      z
        .string()
        .min(2, 'Hospital / clinic name must be at least 2 characters')
        .max(150, 'Hospital / clinic name cannot exceed 150 characters')
        .regex(/^[a-zA-Z0-9\s,.&()'/-]+$/, 'Hospital / clinic name contains invalid characters')
        .regex(/[a-zA-Z]/, 'Hospital / clinic name must contain letters'),
    ),
    registration_number: optionalText(
      z
        .string()
        .min(3, 'Registration number must be at least 3 characters')
        .max(50, 'Registration number cannot exceed 50 characters')
        .regex(/^[a-zA-Z0-9/-]+$/, 'Registration number can only contain letters, numbers, hyphens, and slashes')
        .regex(/[0-9]/, 'Registration number must contain at least one number'),
    ),
    description: descriptionText(1000),
    status: statusSchema.optional(),
  })
  .passthrough();

type DoctorFields = {
  mobile_number?: string | null | undefined;
  alternate_mobile_number?: string | null | undefined;
  pincode?: string | null | undefined;
  country?: string | null | undefined;
};

/** Checks that need more than one field. */
function crossFieldChecks(data: DoctorFields, ctx: z.RefinementCtx): void {
  if (data.pincode) {
    const issue = pincodeIssue(data.pincode, data.country);
    if (issue) ctx.addIssue({ code: 'custom', path: ['pincode'], message: issue });
  }
  const alt = data.alternate_mobile_number?.replace(/\D/g, '');
  const main = data.mobile_number?.replace(/\D/g, '');
  if (alt && main && alt === main) {
    ctx.addIssue({
      code: 'custom',
      path: ['alternate_mobile_number'],
      message: 'Alternate mobile number must be different from the mobile number',
    });
  }
}

export const createAllianceDoctorSchema = baseAllianceDoctorSchema
  .extend({ status: statusSchema.default('ACTIVE') })
  .superRefine(crossFieldChecks);

export const updateAllianceDoctorSchema = baseAllianceDoctorSchema.partial().superRefine(crossFieldChecks);
