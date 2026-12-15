import { z } from 'zod';

import { isShortMapLink } from './mapLink.js';

export const hospitalSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Hospital name is required')
    .min(2, 'Hospital name must be at least 2 characters')
    .max(150, 'Hospital name cannot exceed 150 characters')
    .regex(/^[a-zA-Z0-9\s.,'&-]+$/, 'Hospital name contains invalid characters'),
  phone: z
    .union([
      z
        .string()
        .trim()
        .refine((val) => !val || /^[0-9+\s-]*$/.test(val), {
          message: 'Phone number cannot contain letters or special characters',
        })
        .refine(
          (val) => {
            if (!val) return true;
            const d = val.replace(/\D/g, '');
            return d.length >= 7 && d.length <= 15;
          },
          {
            message: 'Phone number must be between 7 and 15 digits',
          },
        ),
      z.literal(''),
      z.null(),
    ])
    .optional()
    .nullable(),
  // Surrounding spaces are removed before validation; a blank value counts
  // as no email (the field is optional).
  email: z
    .preprocess((v) => (typeof v === 'string' ? v.trim() : v), z.union([
      z
        .string()
        .trim()
        .email('Please enter a valid email address')
        .max(150, 'Email address cannot exceed 150 characters'),
      z.literal(''),
      z.null(),
    ]).optional().nullable()),
  address: z.string().optional().nullable(),
  address_line_1: z
    .union([
      z
        .string()
        .trim()
        .max(255, 'Address line 1 cannot exceed 255 characters')
        .regex(/^[a-zA-Z0-9\s,./#&-]*$/, 'Address line 1 contains invalid characters'),
      z.literal(''),
      z.null(),
    ])
    .optional()
    .nullable(),
  address_line_2: z
    .union([
      z
        .string()
        .trim()
        .max(255, 'Address line 2 cannot exceed 255 characters')
        .regex(/^[a-zA-Z0-9\s,./#&-]*$/, 'Address line 2 contains invalid characters'),
      z.literal(''),
      z.null(),
    ])
    .optional()
    .nullable(),
  city: z
    .union([
      z
        .string()
        .trim()
        .max(100, 'City cannot exceed 100 characters')
        .regex(/^[a-zA-Z\s-]*$/, 'City can only contain letters and spaces'),
      z.literal(''),
      z.null(),
    ])
    .optional()
    .nullable(),
  state: z
    .union([
      z
        .string()
        .trim()
        .max(100, 'State cannot exceed 100 characters')
        .regex(/^[a-zA-Z\s-]*$/, 'State can only contain letters and spaces'),
      z.literal(''),
      z.null(),
    ])
    .optional()
    .nullable(),
  pincode: z
    .union([
      z
        .string()
        .trim()
        .regex(/^[0-9]{5,10}$/, 'Pincode must be between 5 and 10 digits and contain only numbers'),
      z.literal(''),
      z.null(),
    ])
    .optional()
    .nullable(),
  // Shown as a link and a map, so only web addresses are accepted. Left out of
  // an update, the stored link is kept; blank or null clears it.
  map_link: z
    .union([
      z
        .string()
        .trim()
        .max(2048, 'Map link cannot exceed 2048 characters')
        .refine((val) => !val || isWebUrl(val), {
          message: 'Map link must be a valid web address starting with http:// or https://',
        }),
      z.null(),
    ])
    .optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']),
});

function isWebUrl(value: string): boolean {
  return /^https?:\/\/\S+$/i.test(value) && URL.canParse(value);
}

/** Query of `GET /hospitals/map-link?url=`, which expands a Google Maps short link. */
export const mapLinkQuerySchema = z.object({
  url: z
    .string({ message: 'url is required' })
    .trim()
    .max(2048, 'url cannot exceed 2048 characters')
    .refine(isShortMapLink, { message: 'url must be a Google Maps short link' }),
});

export type HospitalInput = z.infer<typeof hospitalSchema>;


/** An empty query value (`?page=`) counts as not sent, so its default applies. */
const blankToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

/** Query of the paginated hospital list (`GET /hospitals?page=&limit=&search=&status=`). */
export const hospitalListQuerySchema = z.object({
  page: z.preprocess(
    blankToUndefined,
    z.coerce
      .number({ message: 'page must be a whole number of 1 or more' })
      .int('page must be a whole number of 1 or more')
      .min(1, 'page must be a whole number of 1 or more')
      .default(1),
  ),
  limit: z.preprocess(
    blankToUndefined,
    z.coerce
      .number({ message: 'limit must be a whole number from 1 to 100' })
      .int('limit must be a whole number from 1 to 100')
      .min(1, 'limit must be a whole number from 1 to 100')
      .max(100, 'limit must be a whole number from 1 to 100')
      .default(25),
  ),
  search: z.preprocess(
    blankToUndefined,
    z.string().trim().max(100, 'search cannot exceed 100 characters').optional(),
  ),
  status: z.preprocess(
    (v) => (typeof v === 'string' ? blankToUndefined(v.trim().toUpperCase()) : v),
    z.enum(['ACTIVE', 'INACTIVE'], { message: 'status must be ACTIVE or INACTIVE' }).optional(),
  ),
  /** complete: email and phone; partial: one of them; missing: neither. */
  contact: z.preprocess(
    blankToUndefined,
    z
      .enum(['complete', 'partial', 'missing'], { message: 'contact must be complete, partial or missing' })
      .optional(),
  ),
  /** Created at or after `from` and at or before `to` (ISO 8601 date-times). */
  from: z.preprocess(
    blankToUndefined,
    z.iso.datetime({ offset: true, message: 'from must be an ISO 8601 date-time' }).optional(),
  ),
  to: z.preprocess(
    blankToUndefined,
    z.iso.datetime({ offset: true, message: 'to must be an ISO 8601 date-time' }).optional(),
  ),
  sortBy: z.preprocess(
    blankToUndefined,
    z
      .enum(['name', 'hospital_code', 'status', 'created_at', 'updated_at'], {
        message: 'sortBy must be name, hospital_code, status, created_at or updated_at',
      })
      .default('created_at'),
  ),
  sortOrder: z.preprocess(
    (v) => (typeof v === 'string' ? blankToUndefined(v.trim().toLowerCase()) : v),
    z.enum(['asc', 'desc'], { message: 'sortOrder must be asc or desc' }).default('desc'),
  ),
  /** IANA time zone the `added` facet counts months in (the viewer's own). */
  tz: z.preprocess(
    blankToUndefined,
    z
      .string()
      .max(64)
      .refine(isTimeZone, { message: 'tz must be an IANA time zone such as Asia/Kolkata' })
      .default('UTC'),
  ),
});

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return /^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(tz);
  } catch {
    return false;
  }
}

export type HospitalListQuery = z.infer<typeof hospitalListQuerySchema>;
