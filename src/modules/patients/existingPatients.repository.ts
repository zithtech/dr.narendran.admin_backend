import crypto from 'node:crypto';

import { pool } from '@/db/pool.js';
import { toStoredPhone } from '@/lib/phone.js';
import { ValidationError } from '@/http/errors.js';

import { ensurePreviousVisitsSchema } from './previousVisitsSchema.js';
import type {
  CreateExistingPatientInput,
  CreatePreviousVisitInput,
  ExistingPatientListingItem,
  ListExistingPatientsOptions,
  PatientPreviousVisit,
} from './existingPatients.types.js';
import type { PatientMedicalDocument } from './patientMedicalHistory.types.js';

/**
 * Previous visits are stored on the patient row, in patients.previous_visits
 * (a JSONB array - see migration 1803200000000). There is no visits table.
 * Every visit carries its own `id`, which patient_medical_documents.previous_visit_id
 * points at.
 *
 * Writes lock the patient row (SELECT ... FOR UPDATE) and rewrite the array
 * inside one transaction, so two concurrent edits cannot lose each other.
 */

const DEFAULT_TENANT_ID = process.env['DEFAULT_TENANT_ID'] || '7718145a-20fb-4c27-89eb-8f1bebf1ab28';

/** Fields stored per visit inside patients.previous_visits. */
type StoredVisit = Omit<PatientPreviousVisit, 'patient_id' | 'tenant_id' | 'documents'>;

const VISIT_FIELDS = [
  'doctor_name',
  'department',
  'diagnosis',
  'symptoms',
  'treatment_details',
  'consultation_notes',
] as const;

async function resolvePatientUuid(client: any, patientIdOrCode: string): Promise<string> {
  if (!patientIdOrCode) return patientIdOrCode;
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(patientIdOrCode);
  if (isUuid) {
    const { rows } = await client.query(
      `SELECT id FROM patients WHERE id = $1 LIMIT 1`,
      [patientIdOrCode],
    );
    if (rows[0]?.id) return rows[0].id;
    return patientIdOrCode;
  }
  const { rows } = await client.query(
    `SELECT id FROM patients WHERE patient_id = $1 OR id::text = $1 LIMIT 1`,
    [patientIdOrCode],
  );
  if (rows[0]?.id) return rows[0].id;
  return patientIdOrCode;
}

function dateOnly(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value ?? '').slice(0, 10);
}

/**
 * A real calendar date as 'YYYY-MM-DD', or null. Accepts a Date or an ISO
 * string (a time part is ignored). Rejects anything else, including
 * impossible dates such as 2024-02-31, which PostgreSQL would refuse to cast.
 */
export function toCalendarDate(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(value.trim());
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  const isReal =
    year >= 1 &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
  return isReal ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

/** The visit date to store; a 400 if it is not a real calendar date. */
function requireVisitDate(value: unknown): string {
  const date = toCalendarDate(value);
  if (!date) {
    throw new ValidationError(`Invalid visit date "${String(value)}". Use a real date in YYYY-MM-DD format.`);
  }
  return date;
}

/**
 * Latest visit date of a patient row `p`, as 'YYYY-MM-DD' text. Compares the
 * ISO strings instead of casting to date (they sort the same way), and skips
 * values not shaped like a date, so one bad stored value cannot fail the list.
 */
const LAST_VISIT_DATE_SQL = `SELECT MAX(v->>'visit_date')
    FROM jsonb_array_elements(p.previous_visits) v
   WHERE v->>'visit_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'`;

/** Newest visit first, as the API has always returned them. */
function sortVisits(visits: StoredVisit[]): StoredVisit[] {
  return [...visits].sort(
    (a, b) =>
      dateOnly(b.visit_date).localeCompare(dateOnly(a.visit_date)) ||
      String(b.created_at).localeCompare(String(a.created_at)),
  );
}

function readVisits(raw: unknown): StoredVisit[] {
  return Array.isArray(raw) ? (raw as StoredVisit[]) : [];
}

/** API shape: the stored visit plus the owning patient's ids. */
function toApiVisit(visit: StoredVisit, patient: { id: string; tenant_id?: string }): PatientPreviousVisit {
  return {
    ...visit,
    visit_date: dateOnly(visit.visit_date),
    patient_id: patient.id,
    ...(patient.tenant_id ? { tenant_id: patient.tenant_id } : {}),
  };
}

function newVisit(
  input: CreatePreviousVisitInput,
  user?: { id?: string; email?: string; fullName?: string },
): StoredVisit {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    visit_date: requireVisitDate(input.visit_date),
    doctor_name: input.doctor_name || null,
    department: input.department || null,
    diagnosis: input.diagnosis || null,
    symptoms: input.symptoms || null,
    treatment_details: input.treatment_details || null,
    consultation_notes: input.consultation_notes || null,
    created_by_id: user?.id || null,
    created_by_name: user?.fullName || user?.email || 'Staff',
    created_at: now,
    updated_at: now,
  };
}

/** Strips the stored array from a patient row returned to the API. */
function withoutVisitsColumn<T extends Record<string, unknown>>(row: T): Omit<T, 'previous_visits'> {
  const { previous_visits: _visits, ...rest } = row;
  return rest;
}

export class ExistingPatientsRepository {
  async listExistingPatients(
    options: ListExistingPatientsOptions,
  ): Promise<{ items: ExistingPatientListingItem[]; total: number }> {
    const client = await pool.connect();
    try {
      await ensurePreviousVisitsSchema(client);
      const page = Math.max(1, Number(options.page) || 1);
      const limit = Math.max(1, Math.min(100, Number(options.limit) || 20));
      const offset = (page - 1) * limit;

      const conditions: string[] = [
        `(p.is_existing_patient = TRUE OR jsonb_array_length(p.previous_visits) > 0)`,
      ];
      const params: any[] = [];
      let pIdx = 1;

      if (options.tenantId) {
        conditions.push(`p.tenant_id = $${pIdx++}::uuid`);
        params.push(options.tenantId);
      }

      if (options.gender && options.gender.trim() && options.gender.toUpperCase() !== 'ALL') {
        conditions.push(`p.gender ILIKE $${pIdx++}`);
        params.push(options.gender.trim());
      }

      if (options.bloodGroup && options.bloodGroup.trim() && options.bloodGroup.toUpperCase() !== 'ALL') {
        conditions.push(`p.blood_group = $${pIdx++}`);
        params.push(options.bloodGroup.trim());
      }

      if (options.search && options.search.trim()) {
        const term = `%${options.search.trim()}%`;
        conditions.push(
          `(p.name ILIKE $${pIdx} OR p.patient_id ILIKE $${pIdx} OR p.phone ILIKE $${pIdx} OR p.email ILIKE $${pIdx}
            OR EXISTS (
              SELECT 1 FROM jsonb_array_elements(p.previous_visits) v
               WHERE v->>'diagnosis' ILIKE $${pIdx}
                  OR v->>'doctor_name' ILIKE $${pIdx}
                  OR v->>'department' ILIKE $${pIdx}
            ))`,
        );
        params.push(term);
        pIdx++;
      }

      const whereClause = conditions.join(' AND ');

      const countRes = await client.query(
        `SELECT COUNT(*)::int AS total FROM patients p WHERE ${whereClause}`,
        params,
      );
      const total = countRes.rows[0]?.total ?? 0;

      const dataSql = `
        SELECT
          p.id,
          p.patient_id,
          p.name,
          p.phone,
          p.email,
          p.date_of_birth,
          p.gender,
          p.blood_group,
          p.address,
          p.address_line_1,
          p.address_line_2,
          p.city,
          p.state,
          p.pincode,
          p.status,
          p.created_at,
          p.updated_at,
          jsonb_array_length(p.previous_visits)::int AS total_previous_visits,
          (${LAST_VISIT_DATE_SQL}) AS last_visit_date
        FROM patients p
        WHERE ${whereClause}
        ORDER BY COALESCE((${LAST_VISIT_DATE_SQL}), to_char(p.created_at, 'YYYY-MM-DD')) DESC,
                 p.created_at DESC
        LIMIT $${pIdx++} OFFSET $${pIdx++}
      `;
      const dataRes = await client.query(dataSql, [...params, limit, offset]);

      return {
        items: dataRes.rows,
        total,
      };
    } finally {
      client.release();
    }
  }

  async getExistingPatientById(patientId: string): Promise<{
    patient: any;
    previous_visits: PatientPreviousVisit[];
    medical_documents: PatientMedicalDocument[];
  } | null> {
    const client = await pool.connect();
    try {
      await ensurePreviousVisitsSchema(client);
      const resolvedId = await resolvePatientUuid(client, patientId);
      const { rows: patientRows } = await client.query(
        `SELECT * FROM patients WHERE id = $1 LIMIT 1`,
        [resolvedId],
      );
      const patient = patientRows[0];
      if (!patient) return null;

      const visits = sortVisits(readVisits(patient.previous_visits)).map((v) => toApiVisit(v, patient));

      const { rows: docRows } = await client.query(
        `SELECT * FROM patient_medical_documents
         WHERE patient_id = $1
         ORDER BY created_at DESC`,
        [resolvedId],
      );

      // A document belongs to the visit it was uploaded for (previous_visit_id).
      // - Linked to a visit that no longer exists (it was deleted): shown under
      //   no visit. It must not be re-attached by date to a remaining visit.
      // - No visit id at all: uploaded before the link was stored. Those fall
      //   back to the visit date, but only when exactly one visit has that
      //   date, so a document is never shown under several same-day visits.
      const visitsPerDate = new Map<string, number>();
      for (const v of visits) {
        visitsPerDate.set(v.visit_date, (visitsPerDate.get(v.visit_date) ?? 0) + 1);
      }
      const visitsWithDocs = visits.map((visit) => ({
        ...visit,
        documents: docRows.filter((d) =>
          d.previous_visit_id
            ? d.previous_visit_id === visit.id
            : Boolean(d.document_date) &&
              dateOnly(d.document_date) === visit.visit_date &&
              visitsPerDate.get(visit.visit_date) === 1,
        ),
      }));

      return {
        patient: withoutVisitsColumn(patient),
        previous_visits: visitsWithDocs,
        medical_documents: docRows,
      };
    } finally {
      client.release();
    }
  }

  async createExistingPatient(
    data: CreateExistingPatientInput,
    user?: { id?: string; email?: string; fullName?: string; tenant_id?: string },
  ): Promise<{
    patient: any;
    previous_visits: PatientPreviousVisit[];
  }> {
    // Build (and validate) the visits before touching the database. Kept in
    // the order they were sent, so the caller can match each returned visit
    // (and its new id) to what it submitted.
    const createdVisits: StoredVisit[] = (Array.isArray(data.previous_visits) ? data.previous_visits : [])
      .filter((v) => Boolean(v?.visit_date))
      .map((v) => newVisit(v, user));

    const client = await pool.connect();
    try {
      await ensurePreviousVisitsSchema(client);
      await client.query('BEGIN');

      // 1. Resolve default hospital ID if not provided
      let hospitalId = data.hospital_id;
      if (!hospitalId) {
        const { rows: hRows } = await client.query(`SELECT id FROM hospitals LIMIT 1`);
        hospitalId = hRows[0]?.id || null;
      }

      const tenantId = user?.tenant_id || DEFAULT_TENANT_ID;

      // 2. Insert the patient together with its visits
      const { rows: pRows } = await client.query(
        `INSERT INTO patients (
          name, phone, email, date_of_birth, gender, blood_group,
          address, address_line_1, address_line_2, city, state, pincode,
          hospital_id, branch_id, status, is_existing_patient, tenant_id,
          previous_visits, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10, $11, $12,
          $13, $14, $15, TRUE, $16::uuid,
          $17::jsonb, NOW(), NOW()
        )
        RETURNING *`,
        [
          data.name.trim(),
          toStoredPhone(data.phone),
          data.email?.trim() || null,
          data.date_of_birth || null,
          data.gender || null,
          data.blood_group || null,
          data.address || null,
          data.address_line_1 || null,
          data.address_line_2 || null,
          data.city || null,
          data.state || null,
          data.pincode || null,
          hospitalId,
          data.branch_id || null,
          data.status || 'ACTIVE',
          tenantId,
          JSON.stringify(createdVisits),
        ],
      );
      const newPatient = pRows[0];

      await client.query('COMMIT');
      return {
        patient: withoutVisitsColumn(newPatient),
        previous_visits: createdVisits.map((v) => toApiVisit(v, newPatient)),
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async updateExistingPatient(
    patientId: string,
    data: Partial<CreateExistingPatientInput>,
  ): Promise<any> {
    const client = await pool.connect();
    try {
      await ensurePreviousVisitsSchema(client);
      const resolvedId = await resolvePatientUuid(client, patientId);
      const updates: string[] = ['is_existing_patient = TRUE', 'updated_at = NOW()'];
      const params: any[] = [];
      let pIdx = 1;

      if (data.name !== undefined) {
        updates.push(`name = $${pIdx++}`);
        params.push(data.name.trim());
      }
      if (data.phone !== undefined) {
        updates.push(`phone = $${pIdx++}`);
        params.push(toStoredPhone(data.phone));
      }
      if (data.email !== undefined) {
        updates.push(`email = $${pIdx++}`);
        params.push(data.email ? data.email.trim() : null);
      }
      if (data.date_of_birth !== undefined) {
        updates.push(`date_of_birth = $${pIdx++}`);
        params.push(data.date_of_birth || null);
      }
      if (data.gender !== undefined) {
        updates.push(`gender = $${pIdx++}`);
        params.push(data.gender || null);
      }
      if (data.blood_group !== undefined) {
        updates.push(`blood_group = $${pIdx++}`);
        params.push(data.blood_group || null);
      }
      if (data.address !== undefined) {
        updates.push(`address = $${pIdx++}`);
        params.push(data.address || null);
      }
      if (data.address_line_1 !== undefined) {
        updates.push(`address_line_1 = $${pIdx++}`);
        params.push(data.address_line_1 || null);
      }
      if (data.address_line_2 !== undefined) {
        updates.push(`address_line_2 = $${pIdx++}`);
        params.push(data.address_line_2 || null);
      }
      if (data.city !== undefined) {
        updates.push(`city = $${pIdx++}`);
        params.push(data.city || null);
      }
      if (data.state !== undefined) {
        updates.push(`state = $${pIdx++}`);
        params.push(data.state || null);
      }
      if (data.pincode !== undefined) {
        updates.push(`pincode = $${pIdx++}`);
        params.push(data.pincode || null);
      }
      if (data.status !== undefined) {
        updates.push(`status = $${pIdx++}`);
        params.push(data.status);
      }

      params.push(resolvedId);
      const sql = `UPDATE patients SET ${updates.join(', ')} WHERE id = $${pIdx} RETURNING *`;
      const { rows } = await client.query(sql, params);
      return rows[0] ? withoutVisitsColumn(rows[0]) : null;
    } finally {
      client.release();
    }
  }

  /**
   * Runs `change` on the patient's visits inside a transaction holding the
   * patient row lock, and saves the result. Returns null if there is no such
   * patient, or whatever `change` returns.
   */
  private async mutateVisits<T>(
    patientId: string,
    change: (
      visits: StoredVisit[],
      patient: { id: string; tenant_id?: string },
    ) => { visits: StoredVisit[]; result: T; markExisting?: boolean } | null,
  ): Promise<T | null> {
    const client = await pool.connect();
    try {
      await ensurePreviousVisitsSchema(client);
      await client.query('BEGIN');
      const resolvedId = await resolvePatientUuid(client, patientId);
      const { rows } = await client.query(
        `SELECT id, tenant_id, previous_visits FROM patients WHERE id = $1 FOR UPDATE`,
        [resolvedId],
      );
      const patient = rows[0];
      if (!patient) {
        await client.query('ROLLBACK');
        return null;
      }

      const outcome = change(readVisits(patient.previous_visits), patient);
      if (!outcome) {
        await client.query('ROLLBACK');
        return null;
      }

      await client.query(
        `UPDATE patients
            SET previous_visits = $2::jsonb,
                ${outcome.markExisting ? 'is_existing_patient = TRUE,' : ''}
                updated_at = NOW()
          WHERE id = $1`,
        [patient.id, JSON.stringify(sortVisits(outcome.visits))],
      );
      await client.query('COMMIT');
      return outcome.result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async addPreviousVisit(
    patientId: string,
    visit: CreatePreviousVisitInput,
    user?: { id?: string; email?: string; fullName?: string; tenant_id?: string },
  ): Promise<PatientPreviousVisit | null> {
    return this.mutateVisits(patientId, (visits, patient) => {
      const created = newVisit(visit, user);
      return { visits: [...visits, created], result: toApiVisit(created, patient), markExisting: true };
    });
  }

  async updatePreviousVisit(
    patientId: string,
    visitId: string,
    visit: Partial<CreatePreviousVisitInput>,
  ): Promise<PatientPreviousVisit | null> {
    return this.mutateVisits(patientId, (visits, patient) => {
      const index = visits.findIndex((v) => v.id === visitId);
      const current = visits[index];
      if (!current) return null;

      const updated: StoredVisit = { ...current, updated_at: new Date().toISOString() };
      if (visit.visit_date !== undefined) updated.visit_date = requireVisitDate(visit.visit_date);
      for (const field of VISIT_FIELDS) {
        if (visit[field] !== undefined) updated[field] = visit[field] ?? null;
      }

      const next = [...visits];
      next[index] = updated;
      return { visits: next, result: toApiVisit(updated, patient) };
    });
  }

  async deletePreviousVisit(patientId: string, visitId: string): Promise<boolean> {
    const deleted = await this.mutateVisits(
      patientId,
      (visits) => {
        if (!visits.some((v) => v.id === visitId)) return null;
        return { visits: visits.filter((v) => v.id !== visitId), result: true };
      },
    );
    // The visit's documents are kept and keep pointing at the deleted visit's
    // id (no foreign key can point into the JSON array). That id matches no
    // visit, so they are shown under none; clearing it would make them look
    // like legacy unlinked documents and the date fallback would move them to
    // another visit on the same day.
    return deleted === true;
  }

  async getPreviousVisits(patientId: string): Promise<PatientPreviousVisit[]> {
    const client = await pool.connect();
    try {
      await ensurePreviousVisitsSchema(client);
      const resolvedId = await resolvePatientUuid(client, patientId);
      const { rows } = await client.query(
        `SELECT id, tenant_id, previous_visits FROM patients WHERE id = $1 LIMIT 1`,
        [resolvedId],
      );
      const patient = rows[0];
      if (!patient) return [];
      return sortVisits(readVisits(patient.previous_visits)).map((v) => toApiVisit(v, patient));
    } finally {
      client.release();
    }
  }
}

export const existingPatientsRepository = new ExistingPatientsRepository();
