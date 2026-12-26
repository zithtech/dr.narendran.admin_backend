import { z } from 'zod';

export const labPhoneSchema = z
  .string()
  .trim()
  .transform((val) => (val === '' ? null : val))
  .nullable()
  .optional()
  .refine(
    (val) => {
      if (!val) return true;
      const digits = val.replace(/\D/g, '');
      return digits.length >= 7 && digits.length <= 15;
    },
    { message: 'Phone number must be between 7 and 15 digits' },
  )
  .refine(
    (val) => {
      if (!val) return true;
      return /^\+?[0-9\s-]+$/.test(val) && !/[a-zA-Z]/.test(val);
    },
    { message: 'Phone number can only contain digits, spaces, hyphens, and an optional leading +' },
  );

export const labEmailSchema = z
  .string()
  .trim()
  .transform((val) => (val === '' ? null : val))
  .nullable()
  .optional()
  .refine(
    (val) => {
      if (!val) return true;
      return /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/.test(val);
    },
    { message: 'Please enter a valid email address' },
  );

const GOOGLE_HOST = /^(?:www\.|maps\.)?google\.(?:com|[a-z]{2}|com?\.[a-z]{2})$/;

/**
 * A Google Maps address: a google.* page under /maps, maps.google.*, or one of
 * Google's "Share" short links (maps.app.goo.gl, goo.gl/maps).
 */
export function isGoogleMapsUrl(value: string): boolean {
  if (!/^https?:\/\/\S+$/i.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  if (host === 'maps.app.goo.gl') return true;
  if (host === 'goo.gl') return url.pathname.startsWith('/maps');
  if (!GOOGLE_HOST.test(host)) return false;
  return host.startsWith('maps.') || url.pathname === '/maps' || url.pathname.startsWith('/maps/');
}

export const labMapLinkSchema = z
  .union([
    z
      .string()
      .trim()
      .max(2048, 'Google Maps link cannot exceed 2048 characters')
      .refine((val) => !val || isGoogleMapsUrl(val), {
        message: 'Enter a valid Google Maps link (https://maps.google.com/… or https://maps.app.goo.gl/…)',
      }),
    z.null(),
  ])
  .optional();

export const labSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Laboratory name must be at least 2 characters')
    .max(150, 'Laboratory name cannot exceed 150 characters')
    .regex(/^[a-zA-Z0-9\s.,'&-]+$/, 'Laboratory name contains invalid characters'),
  phone: labPhoneSchema,
  email: labEmailSchema,
  address_line_1: z
    .string()
    .trim()
    .max(255, 'Address line 1 cannot exceed 255 characters')
    .regex(/^[a-zA-Z0-9\s,./#&-]*$/, 'Address line 1 contains invalid characters')
    .nullable()
    .optional(),
  address_line_2: z
    .string()
    .trim()
    .max(255, 'Address line 2 cannot exceed 255 characters')
    .regex(/^[a-zA-Z0-9\s,./#&-]*$/, 'Address line 2 contains invalid characters')
    .nullable()
    .optional(),
  city: z
    .string()
    .trim()
    .max(100, 'City cannot exceed 100 characters')
    .regex(/^[a-zA-Z\s-]*$/, 'City can only contain letters, spaces, and hyphens')
    .nullable()
    .optional(),
  state: z
    .string()
    .trim()
    .max(100, 'State cannot exceed 100 characters')
    .regex(/^[a-zA-Z\s-]*$/, 'State can only contain letters, spaces, and hyphens')
    .nullable()
    .optional(),
  pincode: z
    .string()
    .trim()
    .nullable()
    .optional()
    .refine(
      (val) => {
        if (!val || val === '') return true;
        return /^[0-9]{5,10}$/.test(val);
      },
      { message: 'Pincode must be between 5 and 10 numeric digits' },
    ),
  map_link: labMapLinkSchema,
  start_time: z.string().trim().nullable().optional().or(z.literal('')),
  end_time: z.string().trim().nullable().optional().or(z.literal('')),
  status: z.enum(['ACTIVE', 'INACTIVE']),
  services: z.array(z.string()).optional(),
});

export type LabInput = z.infer<typeof labSchema>;

const labTimeSchema = (label: string) =>
  z
    .union([
      z
        .string()
        .trim()
        .regex(/^(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)?$/, `${label} must be a valid time (HH:MM)`),
      z.null(),
    ])
    .optional();

/**
 * What a lab may change in its own profile (PUT /lab-portal/profile): the rules
 * of the admin form, and opening hours that are both set (or both blank) with
 * the closing time after the opening time.
 */
export const labProfileSchema = labSchema
  .omit({ status: true, services: true })
  .extend({
    start_time: labTimeSchema('Opening time'),
    end_time: labTimeSchema('Closing time'),
    contact_visibility: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    const start = (data.start_time ?? '').slice(0, 5);
    const end = (data.end_time ?? '').slice(0, 5);
    if (start && !end) {
      ctx.addIssue({ code: 'custom', path: ['end_time'], message: 'Set a closing time as well' });
    } else if (end && !start) {
      ctx.addIssue({ code: 'custom', path: ['start_time'], message: 'Set an opening time as well' });
    } else if (start && end && end <= start) {
      ctx.addIssue({
        code: 'custom',
        path: ['end_time'],
        message: 'Closing time must be later than opening time',
      });
    }
  });

export type LabProfileInput = z.infer<typeof labProfileSchema>;

