import { pool } from '@/db/pool.js';
import type {
  CreateExistingPatientInput,
  CreatePreviousVisitInput,
  ExistingPatientListingItem,
  ListExistingPatientsOptions,
  PatientPreviousVisit,
} from './existingPatients.types.js';
import type { PatientMedicalDocument } from './patientMedicalHistory.types.js';

const DEFAULT_TENANT_ID = process.env['DEFAULT_TENANT_ID'] || '7718145a-20fb-4c27-89eb-8f1bebf1ab28';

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

export class ExistingPatientsRepository {
  async listExistingPatients(
    options: ListExistingPatientsOptions,
  ): Promise<{ items: ExistingPatientListingItem[]; total: number }> {
    const client = await pool.connect();
    try {
      const page = Math.max(1, Number(options.page) || 1);
      const limit = Math.max(1, Math.min(100, Number(options.limit) || 20));
      const offset = (page - 1) * limit;

      const conditions: string[] = ['(p.is_existing_patient = TRUE OR pv.id IS NOT NULL)'];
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
          `(p.name ILIKE $${pIdx} OR p.patient_id ILIKE $${pIdx} OR p.phone ILIKE $${pIdx} OR p.email ILIKE $${pIdx} OR pv.diagnosis ILIKE $${pIdx} OR pv.doctor_name ILIKE $${pIdx} OR pv.department ILIKE $${pIdx})`,
        );
        params.push(term);
        pIdx++;
      }

      const whereClause = conditions.join(' AND ');

      // Count query using subquery of distinct patients
      const countSql = `
        SELECT COUNT(DISTINCT p.id)::int AS total
        FROM patients p
        LEFT JOIN patient_previous_visits pv ON pv.patient_id = p.id
        WHERE ${whereClause}
      `;
      const countRes = await client.query(countSql, params);
      const total = countRes.rows[0]?.total ?? 0;

      // Data query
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
          COUNT(pv.id)::int AS total_previous_visits,
          MAX(pv.visit_date)::text AS last_visit_date
        FROM patients p
        LEFT JOIN patient_previous_visits pv ON pv.patient_id = p.id
        WHERE ${whereClause}
        GROUP BY p.id
        ORDER BY COALESCE(MAX(pv.visit_date)::timestamp, p.created_at) DESC
        LIMIT $${pIdx++} OFFSET $${pIdx++}
      `;
      const dataParams = [...params, limit, offset];
      const dataRes = await client.query(dataSql, dataParams);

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
      const resolvedId = await resolvePatientUuid(client, patientId);
      const { rows: patientRows } = await client.query(
        `SELECT * FROM patients WHERE id = $1 LIMIT 1`,
        [resolvedId],
      );
      if (!patientRows[0]) return null;

      const { rows: visitRows } = await client.query(
        `SELECT * FROM patient_previous_visits 
         WHERE patient_id = $1 
         ORDER BY visit_date DESC, created_at DESC`,
        [resolvedId],
      );

      const { rows: docRows } = await client.query(
        `SELECT * FROM patient_medical_documents 
         WHERE patient_id = $1 
         ORDER BY created_at DESC`,
        [resolvedId],
      );

      // Attach documents to their matching previous visits if linked
      const visitsWithDocs = visitRows.map((visit) => ({
        ...visit,
        documents: docRows.filter(
          (d) => d.previous_visit_id === visit.id || (d.document_date && d.document_date === visit.visit_date),
        ),
      }));

      return {
        patient: patientRows[0],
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
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Resolve default hospital ID if not provided
      let hospitalId = data.hospital_id;
      if (!hospitalId) {
        const { rows: hRows } = await client.query(`SELECT id FROM hospitals LIMIT 1`);
        hospitalId = hRows[0]?.id || null;
      }

      const tenantId = user?.tenant_id || DEFAULT_TENANT_ID;

      // 2. Insert patient record
      const insertPatientSql = `
        INSERT INTO patients (
          name, phone, email, date_of_birth, gender, blood_group,
          address, address_line_1, address_line_2, city, state, pincode,
          hospital_id, branch_id, status, is_existing_patient, tenant_id,
          created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10, $11, $12,
          $13, $14, $15, TRUE, $16::uuid,
          NOW(), NOW()
        )
        RETURNING *
      `;
      const patientParams = [
        data.name.trim(),
        data.phone?.trim() || null,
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
      ];

      const { rows: pRows } = await client.query(insertPatientSql, patientParams);
      const newPatient = pRows[0];

      // 3. Insert previous visits if provided
      const createdVisits: PatientPreviousVisit[] = [];
      if (Array.isArray(data.previous_visits) && data.previous_visits.length > 0) {
        for (const v of data.previous_visits) {
          if (!v.visit_date) continue;
          const { rows: vRows } = await client.query(
            `INSERT INTO patient_previous_visits (
              patient_id, tenant_id, visit_date, doctor_name, department,
              diagnosis, symptoms, treatment_details, consultation_notes,
              created_by_id, created_by_name, created_at, updated_at
            ) VALUES (
              $1, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW(), NOW()
            )
            RETURNING *`,
            [
              newPatient.id,
              tenantId,
              v.visit_date,
              v.doctor_name || null,
              v.department || null,
              v.diagnosis || null,
              v.symptoms || null,
              v.treatment_details || null,
              v.consultation_notes || null,
              user?.id || null,
              user?.fullName || user?.email || 'Staff',
            ],
          );
          if (vRows[0]) {
            createdVisits.push(vRows[0]);
          }
        }
      }

      await client.query('COMMIT');
      return {
        patient: newPatient,
        previous_visits: createdVisits,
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
        params.push(data.phone ? data.phone.trim() : null);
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
      return rows[0] || null;
    } finally {
      client.release();
    }
  }

  async addPreviousVisit(
    patientId: string,
    visit: CreatePreviousVisitInput,
    user?: { id?: string; email?: string; fullName?: string; tenant_id?: string },
  ): Promise<PatientPreviousVisit> {
    const client = await pool.connect();
    try {
      const resolvedId = await resolvePatientUuid(client, patientId);
      const tenantId = user?.tenant_id || DEFAULT_TENANT_ID;

      const { rows } = await client.query(
        `INSERT INTO patient_previous_visits (
          patient_id, tenant_id, visit_date, doctor_name, department,
          diagnosis, symptoms, treatment_details, consultation_notes,
          created_by_id, created_by_name, created_at, updated_at
        ) VALUES (
          $1, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW(), NOW()
        )
        RETURNING *`,
        [
          resolvedId,
          tenantId,
          visit.visit_date,
          visit.doctor_name || null,
          visit.department || null,
          visit.diagnosis || null,
          visit.symptoms || null,
          visit.treatment_details || null,
          visit.consultation_notes || null,
          user?.id || null,
          user?.fullName || user?.email || 'Staff',
        ],
      );

      // Flag patient as existing patient
      await client.query(
        `UPDATE patients SET is_existing_patient = TRUE, updated_at = NOW() WHERE id = $1`,
        [resolvedId],
      );

      return rows[0];
    } finally {
      client.release();
    }
  }

  async updatePreviousVisit(
    visitId: string,
    visit: Partial<CreatePreviousVisitInput>,
  ): Promise<PatientPreviousVisit | null> {
    const client = await pool.connect();
    try {
      const updates: string[] = ['updated_at = NOW()'];
      const params: any[] = [];
      let pIdx = 1;

      if (visit.visit_date !== undefined) {
        updates.push(`visit_date = $${pIdx++}`);
        params.push(visit.visit_date);
      }
      if (visit.doctor_name !== undefined) {
        updates.push(`doctor_name = $${pIdx++}`);
        params.push(visit.doctor_name);
      }
      if (visit.department !== undefined) {
        updates.push(`department = $${pIdx++}`);
        params.push(visit.department);
      }
      if (visit.diagnosis !== undefined) {
        updates.push(`diagnosis = $${pIdx++}`);
        params.push(visit.diagnosis);
      }
      if (visit.symptoms !== undefined) {
        updates.push(`symptoms = $${pIdx++}`);
        params.push(visit.symptoms);
      }
      if (visit.treatment_details !== undefined) {
        updates.push(`treatment_details = $${pIdx++}`);
        params.push(visit.treatment_details);
      }
      if (visit.consultation_notes !== undefined) {
        updates.push(`consultation_notes = $${pIdx++}`);
        params.push(visit.consultation_notes);
      }

      params.push(visitId);
      const sql = `UPDATE patient_previous_visits SET ${updates.join(', ')} WHERE id = $${pIdx} RETURNING *`;
      const { rows } = await client.query(sql, params);
      return rows[0] || null;
    } finally {
      client.release();
    }
  }

  async deletePreviousVisit(visitId: string): Promise<boolean> {
    const client = await pool.connect();
    try {
      const { rowCount } = await client.query(
        `DELETE FROM patient_previous_visits WHERE id = $1`,
        [visitId],
      );
      return (rowCount ?? 0) > 0;
    } finally {
      client.release();
    }
  }

  async getPreviousVisits(patientId: string): Promise<PatientPreviousVisit[]> {
    const client = await pool.connect();
    try {
      const resolvedId = await resolvePatientUuid(client, patientId);
      const { rows } = await client.query(
        `SELECT * FROM patient_previous_visits 
         WHERE patient_id = $1 
         ORDER BY visit_date DESC, created_at DESC`,
        [resolvedId],
      );
      return rows;
    } finally {
      client.release();
    }
  }
}

export const existingPatientsRepository = new ExistingPatientsRepository();
