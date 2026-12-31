import type { PoolClient } from 'pg';

import { pool } from '@/db/pool.js';
import { NotFoundError, ValidationError } from '@/http/errors.js';

import type {
  CreatePatientReferralInput,
  UpdatePatientReferralInput,
} from './patientReferrals.schema.js';

export interface PatientReferral {
  id: string;
  patient_id: string;
  prescription_id: string | null;
  prescription_number: string | null;
  referring_doctor_id: string | null;
  referring_doctor_name: string | null;
  target_type: 'DOCTOR' | 'ALLIANCE_DOCTOR' | 'REFERRAL_PARTNER' | 'OTHER';
  target_doctor_id: string | null;
  target_alliance_doctor_id: string | null;
  target_referral_id: string | null;
  target_name: string;
  target_phone: string | null;
  target_place: string | null;
  specialty: string | null;
  reason: string;
  urgency: 'ROUTINE' | 'SOON' | 'URGENT';
  notes: string | null;
  status: 'REFERRED' | 'SEEN' | 'CANCELLED';
  referred_on: string;
  created_at: string;
  updated_at: string;
}

export interface ReferralTarget {
  id: string;
  type: 'DOCTOR' | 'ALLIANCE_DOCTOR' | 'REFERRAL_PARTNER';
  name: string;
  specialty: string | null;
  place: string | null;
}

export interface ReferralTargets {
  targets: ReferralTarget[];
  specialties: string[];
}

/** Postgres "relation does not exist": the migration has not run on this database yet. */
export const isMissingTable = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: string }).code === '42P01';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A name worth offering: has a letter (drops test entries such as "@#$$" or a long number). */
const HAS_LETTER = `~ '[A-Za-z]'`;

const SELECT_REFERRAL = `
  SELECT
    r.id, r.patient_id, r.prescription_id, p.prescription_number,
    r.referring_doctor_id, rd.name AS referring_doctor_name,
    r.target_type, r.target_doctor_id, r.target_alliance_doctor_id, r.target_referral_id,
    r.target_name,
    COALESCE(td.phone, ad.mobile_number, rp.phone) AS target_phone,
    COALESCE(NULLIF(ad.hospital_clinic_name, ''), NULLIF(COALESCE(td.city, ad.city, rp.city), '')) AS target_place,
    r.specialty, r.reason, r.urgency, r.notes, r.status,
    to_char(r.referred_on, 'YYYY-MM-DD') AS referred_on,
    r.created_at, r.updated_at
  FROM patient_referrals r
  LEFT JOIN prescriptions p ON p.id = r.prescription_id
  LEFT JOIN doctors rd ON rd.id = r.referring_doctor_id
  LEFT JOIN doctors td ON td.id = r.target_doctor_id
  LEFT JOIN alliance_doctors ad ON ad.id = r.target_alliance_doctor_id
  LEFT JOIN referrals rp ON rp.id = r.target_referral_id
`;

async function withClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

/** Patient UUID from a UUID or a patient code (PAT000051). */
async function resolvePatientId(client: PoolClient, idOrCode: string): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    UUID.test(idOrCode)
      ? `SELECT id FROM patients WHERE id = $1 LIMIT 1`
      : `SELECT id FROM patients WHERE patient_id = $1 OR patient_code = $1 LIMIT 1`,
    [idOrCode],
  );
  const id = rows[0]?.id;
  if (!id) throw new NotFoundError('Patient');
  return id;
}

async function getOne(client: PoolClient, id: string): Promise<PatientReferral> {
  const { rows } = await client.query<PatientReferral>(`${SELECT_REFERRAL} WHERE r.id = $1`, [id]);
  const row = rows[0];
  if (!row) throw new NotFoundError('Referral');
  return row;
}

/** The prescription must be this patient's. */
async function checkPrescription(client: PoolClient, patientId: string, prescriptionId: string): Promise<void> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM prescriptions WHERE id = $1 AND patient_id = $2`,
    [prescriptionId, patientId],
  );
  if (!rowCount) throw new ValidationError('That prescription does not belong to this patient');
}

/** Name of the chosen doctor, alliance doctor or referral partner; throws when it does not exist. */
async function targetName(
  client: PoolClient,
  type: Exclude<CreatePatientReferralInput['target_type'], 'OTHER'>,
  id: string,
): Promise<string> {
  const sql =
    type === 'DOCTOR'
      ? 'SELECT name FROM doctors WHERE id = $1'
      : type === 'ALLIANCE_DOCTOR'
        ? 'SELECT name FROM alliance_doctors WHERE id = $1'
        : 'SELECT name FROM referrals WHERE id = $1';
  const { rows } = await client.query<{ name: string }>(sql, [id]);
  const name = rows[0]?.name;
  if (!name) throw new ValidationError('The doctor or specialist chosen no longer exists');
  return name;
}

/** The doctor record of the signed-in user, when they are a doctor. */
async function doctorOfUser(client: PoolClient, userId: string | undefined): Promise<string | null> {
  if (!userId) return null;
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM doctors WHERE id = $1 OR user_account_id = $1 LIMIT 1`,
    [userId],
  );
  return rows[0]?.id ?? null;
}

export const patientReferralsRepository = {
  async listByPatient(patientIdOrCode: string): Promise<PatientReferral[]> {
    return withClient(async (client) => {
      const patientId = await resolvePatientId(client, patientIdOrCode);
      const { rows } = await client.query<PatientReferral>(
        `${SELECT_REFERRAL} WHERE r.patient_id = $1 ORDER BY r.referred_on DESC, r.created_at DESC`,
        [patientId],
      );
      return rows;
    });
  },

  /**
   * Referrals printed on a prescription, cancelled ones left out. None when the
   * table is not there yet (a database the migration has not reached). Not for use
   * inside a transaction: the missing-table error would abort it.
   */
  async listByPrescription(client: PoolClient, prescriptionId: string): Promise<PatientReferral[]> {
    try {
      const { rows } = await client.query<PatientReferral>(
        `${SELECT_REFERRAL} WHERE r.prescription_id = $1 AND r.status <> 'CANCELLED' ORDER BY r.created_at ASC`,
        [prescriptionId],
      );
      return rows;
    } catch (err) {
      if (isMissingTable(err)) return [];
      throw err;
    }
  },

  /** Who a patient can be referred to, and the specialties to choose from. */
  async targets(): Promise<ReferralTargets> {
    return withClient(async (client) => {
      const { rows: targets } = await client.query<ReferralTarget>(`
        SELECT id, 'DOCTOR' AS type, name, NULLIF(specialization, '') AS specialty, NULLIF(city, '') AS place
          FROM doctors
         WHERE UPPER(COALESCE(status, 'ACTIVE')) = 'ACTIVE' AND COALESCE(is_active, true) AND name ${HAS_LETTER}
        UNION ALL
        SELECT id, 'ALLIANCE_DOCTOR', name, NULLIF(specialization, ''),
               COALESCE(NULLIF(hospital_clinic_name, ''), NULLIF(city, ''))
          FROM alliance_doctors
         WHERE UPPER(COALESCE(status, 'ACTIVE')) = 'ACTIVE' AND name ${HAS_LETTER}
        UNION ALL
        SELECT id, 'REFERRAL_PARTNER', name, NULLIF(occupation, ''), NULLIF(city, '')
          FROM referrals
         WHERE UPPER(COALESCE(status, 'ACTIVE')) = 'ACTIVE' AND name ${HAS_LETTER}
        ORDER BY 3
      `);
      const { rows: specs } = await client.query<{ name: string }>(`
        SELECT DISTINCT TRIM(name) AS name FROM (
          SELECT name FROM alliance_doctor_specializations WHERE UPPER(COALESCE(status, 'ACTIVE')) = 'ACTIVE'
          UNION SELECT specialization FROM doctors
          UNION SELECT specialization FROM alliance_doctors
        ) s
        WHERE name ${HAS_LETTER} AND LENGTH(TRIM(name)) BETWEEN 3 AND 60
        ORDER BY 1
      `);
      return { targets, specialties: specs.map((s) => s.name) };
    });
  },

  async create(
    patientIdOrCode: string,
    input: CreatePatientReferralInput,
    userId: string | undefined,
  ): Promise<PatientReferral> {
    return withClient(async (client) => {
      const patientId = await resolvePatientId(client, patientIdOrCode);
      if (input.prescription_id) await checkPrescription(client, patientId, input.prescription_id);

      const type = input.target_type;
      const targetId = type === 'OTHER' ? null : (input.target_id ?? null);
      // The linked record's name, kept so the referral still reads right if it is removed.
      const name = type === 'OTHER' || !targetId ? (input.target_name ?? '') : await targetName(client, type, targetId);

      const referringDoctor = input.referring_doctor_id ?? (await doctorOfUser(client, userId));

      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO patient_referrals (
           patient_id, prescription_id, referring_doctor_id, target_type,
           target_doctor_id, target_alliance_doctor_id, target_referral_id, target_name,
           specialty, reason, urgency, notes, referred_on, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, COALESCE($13::date, CURRENT_DATE), $14)
         RETURNING id`,
        [
          patientId,
          input.prescription_id ?? null,
          referringDoctor,
          type,
          type === 'DOCTOR' ? targetId : null,
          type === 'ALLIANCE_DOCTOR' ? targetId : null,
          type === 'REFERRAL_PARTNER' ? targetId : null,
          name,
          input.specialty,
          input.reason,
          input.urgency,
          input.notes,
          input.referred_on ?? null,
          userId && UUID.test(userId) ? userId : null,
        ],
      );
      return getOne(client, rows[0]!.id);
    });
  },

  async update(
    patientIdOrCode: string,
    id: string,
    input: UpdatePatientReferralInput,
  ): Promise<PatientReferral> {
    return withClient(async (client) => {
      const patientId = await resolvePatientId(client, patientIdOrCode);
      if (input.prescription_id) await checkPrescription(client, patientId, input.prescription_id);

      const current = await getOne(client, id);
      if (current.patient_id !== patientId) throw new NotFoundError('Referral');
      const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
      const next: PatientReferral = { ...current, ...changes };
      const { rowCount } = await client.query(
        `UPDATE patient_referrals
            SET specialty = $1, reason = $2, urgency = $3, notes = $4,
                prescription_id = $5, status = $6, referred_on = $7::date, updated_at = now()
          WHERE id = $8 AND patient_id = $9`,
        [
          next.specialty,
          next.reason,
          next.urgency,
          next.notes,
          next.prescription_id,
          next.status,
          next.referred_on,
          id,
          patientId,
        ],
      );
      if (!rowCount) throw new NotFoundError('Referral');
      return getOne(client, id);
    });
  },

  async remove(patientIdOrCode: string, id: string): Promise<void> {
    await withClient(async (client) => {
      const patientId = await resolvePatientId(client, patientIdOrCode);
      const { rowCount } = await client.query(
        `DELETE FROM patient_referrals WHERE id = $1 AND patient_id = $2`,
        [id, patientId],
      );
      if (!rowCount) throw new NotFoundError('Referral');
    });
  },
};
