import type { Pool, PoolClient } from 'pg';
import { ValidationError } from '@/http/errors.js';

export const EMERGENCY_PHONE_SAME_AS_PATIENT_MESSAGE =
  'Patient mobile number and emergency contact mobile number must be different.';

/**
 * Normalizes phone numbers into canonical E.164-like representation:
 * - Trims whitespace, removes hyphens, spaces, and formatting characters.
 * - Converts leading '00' international prefix into '+'.
 * - Preserves international country codes (e.g. +1, +44, +65, +971).
 * - Standardizes Indian phone numbers (country code +91):
 *   - 10-digit numbers: adds '+91'
 *   - 11-digit numbers starting with '0' (trunk prefix): strips '0' and adds '+91'
 *   - 12-digit numbers starting with '91': adds '+'
 * - Returns empty string for empty/null input.
 */
export function normalizePhoneNumber(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = String(raw).trim();
  if (!trimmed) return '';

  let isIntl = false;
  let digits = '';

  if (trimmed.startsWith('+')) {
    isIntl = true;
    digits = trimmed.slice(1).replace(/\D/g, '');
  } else if (trimmed.startsWith('00')) {
    isIntl = true;
    digits = trimmed.slice(2).replace(/\D/g, '');
  } else {
    digits = trimmed.replace(/\D/g, '');
  }

  if (!digits) return '';

  if (isIntl) {
    return '+' + digits;
  }

  // 11 digits starting with 0 (Indian trunk dialing: 09361050733)
  if (digits.length === 11 && digits.startsWith('0')) {
    return '+91' + digits.slice(1);
  }

  // 12 digits starting with 91 (Indian number without +: 919361050733)
  if (digits.length === 12 && digits.startsWith('91')) {
    return '+' + digits;
  }

  // 10 digits standard mobile number (default +91)
  if (digits.length === 10) {
    return '+91' + digits;
  }

  return digits;
}

export interface ExistingPatientPhoneMatch {
  id: string;
  name: string;
  phone: string;
  patient_code: string | null;
}

/**
 * Checks PostgreSQL for an existing patient whose phone number matches the normalized form.
 * Handles variations in stored data (spaces, hyphens, +91, leading 0, plain 10 digits),
 * while strictly separating numbers belonging to different country codes.
 */
export async function findPatientByPhoneNumber(
  clientOrPool: Pool | PoolClient,
  phone: string | null | undefined,
  excludePatientId?: string | null,
): Promise<ExistingPatientPhoneMatch | null> {
  const normalized = normalizePhoneNumber(phone);
  if (!normalized) return null;

  const whereExclude = excludePatientId ? 'AND id != $2' : '';
  const sql = `
    SELECT id, name, phone, COALESCE(patient_code, patient_id) AS patient_code
    FROM patients
    WHERE phone IS NOT NULL AND TRIM(phone) != ''
      AND (
        CASE
          WHEN TRIM(phone) LIKE '+%' THEN '+' || REGEXP_REPLACE(SUBSTRING(TRIM(phone) FROM 2), '\\D', '', 'g')
          WHEN TRIM(phone) LIKE '00%' THEN '+' || REGEXP_REPLACE(SUBSTRING(TRIM(phone) FROM 3), '\\D', '', 'g')
          WHEN LENGTH(REGEXP_REPLACE(phone, '\\D', '', 'g')) = 11 AND REGEXP_REPLACE(phone, '\\D', '', 'g') LIKE '0%'
            THEN '+91' || SUBSTRING(REGEXP_REPLACE(phone, '\\D', '', 'g') FROM 2)
          WHEN LENGTH(REGEXP_REPLACE(phone, '\\D', '', 'g')) = 12 AND REGEXP_REPLACE(phone, '\\D', '', 'g') LIKE '91%'
            THEN '+' || REGEXP_REPLACE(phone, '\\D', '', 'g')
          WHEN LENGTH(REGEXP_REPLACE(phone, '\\D', '', 'g')) = 10
            THEN '+91' || REGEXP_REPLACE(phone, '\\D', '', 'g')
          ELSE REGEXP_REPLACE(phone, '\\D', '', 'g')
        END
      ) = $1
      ${whereExclude}
    LIMIT 1
  `;

  const params = excludePatientId ? [normalized, excludePatientId] : [normalized];
  const { rows } = await clientOrPool.query<ExistingPatientPhoneMatch>(sql, params);
  return rows[0] || null;
}

/**
 * Validates that patient mobile number and emergency contact mobile number are different.
 * Normalizes both numbers to handle spaces, hyphens, and country codes (+91, trunk-0, etc.).
 * If emergency contact number is empty/optional, no error is thrown.
 */
export function validatePatientAndEmergencyPhones(
  patientPhone?: string | null,
  emergencyContacts?: any,
): void {
  if (!patientPhone) return;
  const normPatient = normalizePhoneNumber(patientPhone);
  if (!normPatient) return;

  if (!emergencyContacts) return;
  let contacts = emergencyContacts;
  if (typeof contacts === 'string') {
    try {
      contacts = JSON.parse(contacts);
    } catch {
      return;
    }
  }
  const list = Array.isArray(contacts) ? contacts : [contacts];
  for (const c of list) {
    if (c && typeof c === 'object') {
      const contactPhone = (c as any).phone || (c as any).phoneNumber || (c as any).mobileNumber;
      if (contactPhone) {
        const normEmergency = normalizePhoneNumber(contactPhone);
        if (normEmergency && normEmergency === normPatient) {
          throw new ValidationError(EMERGENCY_PHONE_SAME_AS_PATIENT_MESSAGE);
        }
      }
    }
  }
}

