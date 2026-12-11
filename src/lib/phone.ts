/**
 * Patient mobile numbers are stored as plain 10 digits, e.g. "6382123756".
 *
 * Numbers that are not recognisably Indian mobiles (landlines, other country
 * codes) are kept as entered rather than being cut down to something wrong.
 */
const INDIAN_MOBILE = /^(?:91|0)?([6-9]\d{9})$/;

/** The 10-digit mobile, or null when `raw` is not an Indian mobile number. */
export function toMobile(raw: string | null | undefined): string | null {
  if (!raw || !/^[\d\s()+.-]+$/.test(raw)) return null;
  // "+65 9123 4567" also has 10 digits; an explicit country code must be 91.
  if (/^\s*(?:\+|00)(?!\s*91)/.test(raw)) return null;
  return INDIAN_MOBILE.exec(raw.replace(/\D/g, '').replace(/^00/, ''))?.[1] ?? null;
}

/** The value to store: 10 digits when possible, else trimmed; empty is null. */
export function toStoredPhone(raw: string | null | undefined): string | null {
  return toMobile(raw) ?? (raw?.trim() || null);
}

const CONTACT_PHONE_KEYS = ['phone', 'phoneNumber', 'mobileNumber'] as const;

/** Applies `toStoredPhone` to every emergency contact, leaving the rest as is. */
export function normalizeContactPhones(contacts: unknown): unknown {
  if (!Array.isArray(contacts)) return contacts;
  return contacts.map((contact: unknown) => {
    if (contact === null || typeof contact !== 'object') return contact;
    const copy: Record<string, unknown> = { ...contact };
    for (const key of CONTACT_PHONE_KEYS) {
      const value = copy[key];
      if (typeof value === 'string') copy[key] = toStoredPhone(value) ?? '';
    }
    return copy;
  });
}
