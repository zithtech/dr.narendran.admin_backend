import { z } from 'zod';

/** Trims, and treats an empty value as "not recorded". */
const optionalText = (label: string, max: number) =>
  z
    .string()
    .trim()
    .max(max, `${label} cannot exceed ${max} characters`)
    .nullable()
    .transform((value) => value || null);

const dateOfBirth = z
  .union([z.iso.date('Please enter a valid date of birth'), z.literal('')])
  .nullable()
  .transform((value) => value || null)
  .refine(
    (value) => value === null || (value >= '1900-01-01' && value <= new Date().toISOString().slice(0, 10)),
    'Date of birth must be between 1900 and today',
  );

const emergencyContact = z.object({
  name: z.string().trim().min(1, 'Contact name is required').max(100, 'Contact name is too long'),
  relation: z.string().trim().max(50, 'Relationship is too long').default(''),
  phone: z
    .string()
    .trim()
    .regex(/^\+?[\d\s-]+$/, 'Please enter a valid contact phone number')
    .refine((value) => {
      const digits = value.replace(/\D/g, '').length;
      return digits >= 10 && digits <= 15;
    }, 'Contact phone number must have 10 to 15 digits'),
});

/**
 * What a patient may change on their own record. Phone and email are left out on
 * purpose: they identify the patient's records and login, so the hospital changes them.
 * Blood group and vitals are clinical data recorded by the hospital.
 */
export const updateOwnProfileSchema = z
  .strictObject({
    name: z.string().trim().min(1, 'Name cannot be empty').max(150, 'Name is too long'),
    date_of_birth: dateOfBirth,
    gender: z.enum(['MALE', 'FEMALE', 'OTHER']).nullable(),
    marital_status: z.enum(['SINGLE', 'MARRIED', 'DIVORCED', 'WIDOWED']).nullable(),
    occupation: optionalText('Occupation', 150),
    address_line_1: optionalText('Address line 1', 255),
    address_line_2: optionalText('Address line 2', 255),
    city: optionalText('City', 100),
    state: optionalText('State', 100),
    pincode: optionalText('Pincode', 10),
    emergency_contact: emergencyContact.nullable(),
  })
  .partial();

export type UpdateOwnProfileInput = z.infer<typeof updateOwnProfileSchema>;
