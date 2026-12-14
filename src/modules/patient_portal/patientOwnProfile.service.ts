import { mapDatabaseError } from '@/db/errors.js';
import { pool } from '@/db/pool.js';
import { NotFoundError } from '@/http/errors.js';
import {
  deletePatientProfileImage,
  uploadPatientProfileImage,
} from '@/modules/patients/patientProfileImage.service.js';
import { signProfileUrl } from '@/modules/patients/patients.service.js';
import { validatePatientAndEmergencyPhones } from '@/modules/patients/phoneValidation.utils.js';

import { patientPortalService } from './patient_portal.service.js';
import type { UpdateOwnProfileInput } from './patientOwnProfile.schema.js';

export interface EmergencyContact {
  name: string;
  relation: string;
  phone: string;
}

interface PatientRow {
  id: string;
  user_account_id: string | null;
  patient_code: string | null;
  name: string;
  phone: string | null;
  email: string | null;
  date_of_birth: string | null;
  gender: string | null;
  marital_status: string | null;
  occupation: string | null;
  blood_group: string | null;
  height_cm: string | null;
  weight_kg: string | null;
  address: string | null;
  address_line_1: string | null;
  address_line_2: string | null;
  city: string | null;
  state: string | null;
  pincode: string | null;
  emergency_contacts: unknown;
  profile_image_url: string | null;
  status: string;
  hospital_name: string | null;
  branch_name: string | null;
  created_at: string;
}

export type OwnProfile = Omit<PatientRow, 'user_account_id' | 'emergency_contacts'> & {
  emergency_contact: EmergencyContact | null;
};

const text = (value: unknown) => (typeof value === 'string' ? value : '');

function contactList(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === 'object')
    : [];
}

/** The mobile app stores `relationship` / `phoneNumber`, the admin portal `relation` / `phone`. */
function firstContact(value: unknown): EmergencyContact | null {
  const contact = contactList(value)[0];
  if (!contact) return null;
  return {
    name: text(contact['name']),
    relation: text(contact['relation']) || text(contact['relationship']),
    phone: text(contact['phone']) || text(contact['phoneNumber']),
  };
}

/**
 * The signed-in patient's own record: the one linked to the login or, for a login the
 * hospital has not linked yet, the single unlinked record carrying its phone or email
 * (the same match the portal uses for appointments and prescriptions).
 */
async function findOwnRecord(userId: string): Promise<PatientRow | null> {
  const ids = await patientPortalService.resolveAllPatientIdentityIds(userId);
  const { rows } = await pool.query<PatientRow>(
    `SELECT p.id, p.user_account_id, COALESCE(p.patient_code, p.patient_id) AS patient_code,
            p.name, p.phone, p.email, p.date_of_birth::text AS date_of_birth, p.gender,
            p.marital_status, p.occupation, p.blood_group, p.height_cm, p.weight_kg, p.address,
            p.address_line_1, p.address_line_2, p.city, p.state, p.pincode, p.emergency_contacts,
            p.profile_image_url, p.status, h.name AS hospital_name, b.name AS branch_name,
            p.created_at
       FROM patients p
       LEFT JOIN hospitals h ON h.id = p.hospital_id
       LEFT JOIN hospital_branches b ON b.id = p.branch_id
      WHERE p.id = ANY($1::uuid[]) AND (p.user_account_id IS NULL OR p.user_account_id = $2)
      ORDER BY (p.user_account_id IS NOT NULL) DESC
      LIMIT 2`,
    [ids, userId],
  );
  const first = rows[0];
  if (!first) return null;
  // Several unlinked matches (a family sharing one phone) are ambiguous: show none of them.
  return first.user_account_id || rows.length === 1 ? first : null;
}

async function requireOwnRecord(userId: string): Promise<PatientRow> {
  const record = await findOwnRecord(userId);
  if (!record) {
    throw new NotFoundError('Your login is not linked to a patient record yet.');
  }
  return record;
}

async function getOwnProfile(userId: string): Promise<OwnProfile | null> {
  const record = await findOwnRecord(userId);
  if (!record) return null;
  const { user_account_id: _login, emergency_contacts, ...profile } = record;
  return {
    ...profile,
    profile_image_url: profile.profile_image_url
      ? await signProfileUrl(profile.profile_image_url)
      : null,
    emergency_contact: firstContact(emergency_contacts),
  };
}

async function setPhoto(patientId: string, url: string | null): Promise<void> {
  await pool.query(
    'UPDATE patients SET profile_image_url = $2, updated_at = NOW() WHERE id = $1',
    [patientId, url],
  );
}

export const patientOwnProfileService = {
  getOwnProfile,

  async updateOwnProfile(userId: string, input: UpdateOwnProfileInput): Promise<OwnProfile | null> {
    const current = await requireOwnRecord(userId);
    const { emergency_contact: contact, ...fields } = input;
    const next = { ...current, ...fields };

    const touchesAddress = (
      ['address_line_1', 'address_line_2', 'city', 'state', 'pincode'] as const
    ).some((key) => key in fields);
    if (touchesAddress) {
      next.address =
        [next.address_line_1, next.address_line_2, next.city, next.state, next.pincode]
          .filter(Boolean)
          .join(', ') || null;
    }

    let contacts = current.emergency_contacts;
    if (contact !== undefined) {
      if (contact) validatePatientAndEmergencyPhones(current.phone, [contact]);
      // Only the first contact is shown here, so any others are kept.
      contacts = [...(contact ? [contact] : []), ...contactList(contacts).slice(1)];
    }

    try {
      await pool.query(
        `UPDATE patients
            SET name = $2, date_of_birth = $3, gender = $4, marital_status = $5, occupation = $6,
                address = $7, address_line_1 = $8, address_line_2 = $9, city = $10, state = $11,
                pincode = $12, emergency_contacts = $13::jsonb, updated_at = NOW()
          WHERE id = $1`,
        [
          current.id,
          next.name,
          next.date_of_birth,
          next.gender,
          next.marital_status,
          next.occupation,
          next.address,
          next.address_line_1,
          next.address_line_2,
          next.city,
          next.state,
          next.pincode,
          contacts === null ? null : JSON.stringify(contacts),
        ],
      );
    } catch (error) {
      throw mapDatabaseError(error);
    }
    return getOwnProfile(userId);
  },

  async updatePhoto(
    userId: string,
    file: { buffer: Buffer; mimetype: string; originalname: string },
  ): Promise<OwnProfile | null> {
    const record = await requireOwnRecord(userId);
    const uploaded = await uploadPatientProfileImage({
      buffer: file.buffer,
      mimeType: file.mimetype,
      originalName: file.originalname,
      subfolder: record.id,
    });
    try {
      await setPhoto(record.id, uploaded.url);
    } catch (error) {
      await deletePatientProfileImage(uploaded.key);
      throw error;
    }
    return getOwnProfile(userId);
  },

  async removePhoto(userId: string): Promise<OwnProfile | null> {
    const record = await requireOwnRecord(userId);
    await setPhoto(record.id, null);
    return getOwnProfile(userId);
  },
};
