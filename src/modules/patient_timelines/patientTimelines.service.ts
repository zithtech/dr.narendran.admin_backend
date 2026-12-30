import { pool } from '@/db/pool.js';
import { NotFoundError } from '@/http/errors.js';
import { signPhotoUrl } from '@/modules/s3/signStoredUrl.js';

import { medicalTimelineService } from '../patients/medicalTimeline.service.js';
import type {
  MedicalHistoryResponse,
  MedicalTimelineResponse,
} from '../patients/medicalTimeline.types.js';
import { MedicalHistoryPdfService } from '../patients/pdf/index.js';
import type {
  AdminPatientListQuery,
  AdminPatientTimelineQuery,
  PatientCountsQuery,
} from './patientTimelines.schema.js';

async function signProfileUrl(url?: string | null): Promise<string | null> {
  return signPhotoUrl(url);
}

export interface AdminPatientListItem {
  id: string;
  patient_id?: string | null;
  patient_code?: string | null;
  legacy_patient_code?: string | null;
  user_account_id: string | null;
  hospital_id: string;
  hospital_name: string | null;
  branch_id: string | null;
  branch_name: string | null;
  name: string;
  phone: string | null;
  email: string | null;
  date_of_birth: string | null;
  gender: string | null;
  address: string | null;
  status: string;
  blood_group: string | null;
  profile_image_url: string | null;
  created_at: string;
  updated_at: string;
}

export interface AdminPatientListResult {
  patients: AdminPatientListItem[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalCount: number;
    totalPages: number;
  };
}

/** The figures above the Patient Timelines list, each as the list counts it with that filter. */
export interface PatientCounts {
  total: number;
  active: number;
  male: number;
  female: number;
  other: number;
  month: number;
  lastMonth: number;
  week: number;
}

export class PatientTimelinesService {
  /** Every figure in one query, with the conditions getPatients uses for each filter. */
  async countPatients(days: PatientCountsQuery): Promise<PatientCounts> {
    const { rows } = await pool.query(
      `SELECT
         COUNT(*)::int AS total,
         (COUNT(*) FILTER (WHERE UPPER(p.status) = 'ACTIVE'))::int AS active,
         (COUNT(*) FILTER (WHERE UPPER(p.gender) = 'MALE'))::int AS male,
         (COUNT(*) FILTER (WHERE UPPER(p.gender) = 'FEMALE'))::int AS female,
         (COUNT(*) FILTER (WHERE UPPER(p.gender) = 'OTHER'))::int AS other,
         (COUNT(*) FILTER (WHERE p.created_at >= $1::timestamptz))::int AS month,
         (COUNT(*) FILTER (
           WHERE p.created_at >= $2::timestamptz AND p.created_at <= $3::timestamptz
         ))::int AS "lastMonth",
         (COUNT(*) FILTER (WHERE p.created_at >= $4::timestamptz))::int AS week
       FROM patients p`,
      [days.monthFrom, days.lastFrom, days.lastTo, days.weekFrom],
    );
    return rows[0] as PatientCounts;
  }

  /**
   * Fetch paginated list of registered patients with search and filtering
   */
  async getPatients(query: AdminPatientListQuery): Promise<AdminPatientListResult> {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 10));
    const offset = (page - 1) * limit;

    const conditions: string[] = ['1=1'];
    const values: any[] = [];

    // Search filter
    if (query.search && query.search.trim()) {
      const s = `%${query.search.trim()}%`;
      values.push(s);
      conditions.push(`(
        p.name ILIKE $${values.length} OR 
        p.phone ILIKE $${values.length} OR 
        p.email ILIKE $${values.length} OR 
        p.patient_code ILIKE $${values.length} OR 
        p.patient_id ILIKE $${values.length} OR 
        p.legacy_patient_code ILIKE $${values.length} OR 
        p.id::text ILIKE $${values.length}
      )`);
    }

    // Gender filter
    if (query.gender && query.gender.toUpperCase() !== 'ALL') {
      values.push(query.gender.toUpperCase());
      conditions.push(`UPPER(p.gender) = $${values.length}`);
    }

    // Status filter
    if (query.status && query.status.toUpperCase() !== 'ALL') {
      values.push(query.status.toUpperCase());
      conditions.push(`UPPER(p.status) = $${values.length}`);
    }

    // Registered date range
    if (query.registeredFrom && query.registeredFrom.trim()) {
      values.push(query.registeredFrom.trim());
      conditions.push(`p.created_at >= $${values.length}::timestamptz`);
    }

    if (query.registeredTo && query.registeredTo.trim()) {
      values.push(query.registeredTo.trim());
      conditions.push(`p.created_at <= $${values.length}::timestamptz`);
    }

    const whereClause = conditions.join(' AND ');

    // 1. Total count query
    const countSql = `
      SELECT COUNT(*)::int AS total
      FROM patients p
      WHERE ${whereClause}
    `;
    const countRes = await pool.query(countSql, values);
    const totalCount = countRes.rows[0]?.total || 0;
    const totalPages = Math.ceil(totalCount / limit) || 1;

    // 2. Data query
    values.push(limit);
    const limitIndex = values.length;
    values.push(offset);
    const offsetIndex = values.length;

    const dataSql = `
      SELECT p.*,
             COALESCE(p.patient_code, p.patient_id) AS patient_code,
             COALESCE(p.patient_code, p.patient_id) AS patient_id,
             p.legacy_patient_code,
             h.name AS hospital_name,
             b.name AS branch_name
      FROM patients p
      LEFT JOIN hospitals h ON p.hospital_id = h.id
      LEFT JOIN hospital_branches b ON p.branch_id = b.id
      WHERE ${whereClause}
      ORDER BY p.created_at DESC
      LIMIT $${limitIndex} OFFSET $${offsetIndex}
    `;

    const dataRes = await pool.query(dataSql, values);
    const patients: AdminPatientListItem[] = [];

    for (const row of dataRes.rows) {
      const signedUrl = await signProfileUrl(row.profile_image_url);
      patients.push({
        id: row.id,
        patient_id: row.patient_id || row.patient_code || null,
        patient_code: row.patient_code || row.patient_id || null,
        legacy_patient_code: row.legacy_patient_code || null,
        user_account_id: row.user_account_id,
        hospital_id: row.hospital_id,
        hospital_name: row.hospital_name || null,
        branch_id: row.branch_id || null,
        branch_name: row.branch_name || null,
        name: row.name,
        phone: row.phone || null,
        email: row.email || null,
        date_of_birth: row.date_of_birth || null,
        gender: row.gender || null,
        address: row.address || null,
        status: row.status || 'ACTIVE',
        blood_group: row.blood_group || null,
        profile_image_url: signedUrl,
        created_at: row.created_at,
        updated_at: row.updated_at,
      });
    }

    return {
      patients,
      pagination: {
        page,
        limit,
        total: totalCount,
        totalCount,
        totalPages,
      },
    };
  }

  /**
   * Fetch complete medical timeline for a specific patient
   */
  async getPatientTimeline(
    patientId: string,
    query: AdminPatientTimelineQuery,
  ): Promise<MedicalTimelineResponse> {
    // Verify patient exists
    const checkRes = await pool.query(
      `SELECT id, user_account_id FROM patients WHERE id::text = $1 OR user_account_id::text = $1 LIMIT 1`,
      [patientId],
    );

    if (checkRes.rows.length === 0) {
      throw new NotFoundError('Patient');
    }

    // Handle year filter if provided without specific dates
    let from_date = query.from_date;
    let to_date = query.to_date;
    if (query.year && query.year.toUpperCase() !== 'ALL' && !from_date && !to_date) {
      from_date = `${query.year}-01-01`;
      to_date = `${query.year}-12-31`;
    }

    // Call existing clinical timeline engine
    return medicalTimelineService.getMedicalTimeline(patientId, {
      page: query.page,
      limit: query.limit,
      type: query.type as any,
      from_date,
      to_date,
    });
  }

  /**
   * Generate downloadable medical history PDF for patient
   */
  async getPatientHistoryPdf(patientId: string): Promise<Buffer> {
    // Verify patient exists
    const checkRes = await pool.query(
      `SELECT id, user_account_id FROM patients WHERE id::text = $1 OR user_account_id::text = $1 LIMIT 1`,
      [patientId],
    );

    if (checkRes.rows.length === 0) {
      throw new NotFoundError('Patient');
    }

    const history: MedicalHistoryResponse = await medicalTimelineService.getMedicalHistory(patientId, {});
    return MedicalHistoryPdfService.generatePdf(history);
  }
}

export const patientTimelinesService = new PatientTimelinesService();
