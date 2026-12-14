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

/**
 * A country-aware identity for comparing two phone numbers, or null when
 * `raw` is too short or not a phone number at all. Equal keys mean the same
 * number: Indian mobiles become "+91" and 10 digits in every format, a number
 * with another country code keeps that code ("+65 6382 1237" is "+6563821237",
 * never the Indian mobile 6563821237), and a number with no country code that
 * is not an Indian mobile is kept as its digits.
 *
 * Never compare only the last 10 digits: that makes numbers from different
 * countries equal. `phoneKeySql` is the same rule in SQL.
 */
export function toPhoneKey(raw: string | null | undefined): string | null {
  if (!raw || !/^[\d\s()+.-]+$/.test(raw)) return null;
  const mobile = toMobile(raw);
  if (mobile) return `+91${mobile}`;
  const digits = raw.replace(/\D/g, '');
  if (/^\s*(?:\+|00)/.test(raw)) {
    const international = digits.replace(/^00/, '');
    return international.length >= 10 ? `+${international}` : null;
  }
  return digits.length >= 10 ? digits : null;
}

/**
 * `toPhoneKey` as a SQL expression over the trusted column expression `column`
 * (never user input). Backslash-free so it survives template literals.
 */
export function phoneKeySql(column: string): string {
  const digits = `REGEXP_REPLACE(${column}, '[^0-9]', '', 'g')`;
  const noIntlPrefix = `REGEXP_REPLACE(${digits}, '^00', '')`;
  return `(CASE
    WHEN ${column} IS NULL OR ${column} !~ '^[0-9[:space:]()+.-]+$' THEN NULL
    WHEN ${column} !~ '^[[:space:]]*([+]|00)(?![[:space:]]*91)'
         AND ${noIntlPrefix} ~ '^(91|0)?[6-9][0-9]{9}$'
      THEN '+91' || RIGHT(${noIntlPrefix}, 10)
    WHEN ${column} ~ '^[[:space:]]*([+]|00)'
      THEN CASE WHEN LENGTH(${noIntlPrefix}) >= 10 THEN '+' || ${noIntlPrefix} END
    WHEN LENGTH(${digits}) >= 10 THEN ${digits}
  END)`;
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
