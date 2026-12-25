import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { runPagedList } from '@/shared/services/pagedList.js';

/**
 * Paged lists against real SQL: prescriptions keep their patient and appointment filters,
 * doctors with rows under both of their ids come back once, and shift history is paged
 * in the database.
 *
 * Skipped unless SCRATCH_DATABASE_URL points at a Postgres the test may create a database in.
 */
const ADMIN_URL = process.env['SCRATCH_DATABASE_URL'];
const DB = `paged_narrowing_test_${process.pid}`;

const TENANT = '7718145a-20fb-4c27-89eb-8f1bebf1ab28';
const PATIENT = '10000000-0000-4000-8000-000000000001';
const PATIENT_ACCOUNT = '10000000-0000-4000-8000-000000000002';
const OTHER_PATIENT = '10000000-0000-4000-8000-000000000003';
const DOCTOR = '20000000-0000-4000-8000-000000000001';
const DOCTOR_ACCOUNT = '20000000-0000-4000-8000-000000000002';
const VISIT = '30000000-0000-4000-8000-000000000001';
const OTHER_VISIT = '30000000-0000-4000-8000-000000000002';
const SHIFT = '40000000-0000-4000-8000-000000000001';

describe.skipIf(!ADMIN_URL)('Paged lists narrow and count in SQL', () => {
  let server: pg.Client;
  let db: pg.Pool;
  let run: typeof runPagedList;

  beforeAll(async () => {
    server = new pg.Client({ connectionString: ADMIN_URL });
    await server.connect();
    await server.query(`CREATE DATABASE ${DB}`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DB}`;
    vi.stubEnv('TEST_DATABASE_URL', url.toString());
    vi.resetModules();
    ({ pool: db } = await import('@/db/pool.js'));
    ({ runPagedList: run } = await import('@/shared/services/pagedList.js'));
    await db.query(`
      CREATE TABLE user_accounts (id uuid PRIMARY KEY, username text, role text, status text,
        first_name text, last_name text, tenant_id uuid);
      CREATE TABLE admin_users (id uuid PRIMARY KEY, name text, username text, role text, status text,
        first_name text, last_name text, tenant_id uuid);
      CREATE TABLE hospital_staff (id uuid PRIMARY KEY, name text, role text, email text, status text,
        branch_id uuid, hospital_id uuid, tenant_id uuid);
      CREATE TABLE hospitals (id uuid PRIMARY KEY, name text);
      CREATE TABLE hospital_branches (id uuid PRIMARY KEY, name text, hospital_id uuid, tenant_id uuid);
      CREATE TABLE doctors (id uuid PRIMARY KEY, user_account_id uuid, doctor_code text, name text, phone text,
        email text, specialization text, status text, hospital_id uuid, branch_id uuid,
        medical_registration_number text, qualification text, years_of_experience int, clinic_address text,
        address_line_1 text, address_line_2 text, city text, state text, pincode text, profile_image_url text,
        podcast_url text, gender text, tenant_id uuid, created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now());
      CREATE TABLE doctor_reviews (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), doctor_id uuid, rating int,
        status text DEFAULT 'ACTIVE');
      CREATE TABLE doctor_locations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), doctor_id uuid);
      CREATE TABLE patients (id uuid PRIMARY KEY, user_account_id uuid, user_id uuid, name text, patient_id text,
        phone text, gender text, date_of_birth date, blood_group text, height_cm numeric, weight_kg numeric,
        blood_pressure text, blood_sugar text, body_temperature text, custom_vitals jsonb);
      CREATE TABLE appointments (id uuid PRIMARY KEY, patient_id uuid, doctor_id uuid, patient_name text,
        patient_phone text);
      CREATE TABLE prescriptions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), prescription_number text,
        patient_id uuid, doctor_id uuid, appointment_id uuid, prescription_date timestamptz DEFAULT now(),
        status text DEFAULT 'active', additional_notes text, created_at timestamptz DEFAULT now(), image_url text,
        prescription_type text, prescription_url text, follow_up_days int, follow_up_date date, follow_up_status text);
      CREATE TABLE prescription_medicines (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), prescription_id uuid,
        medicine_id uuid, medicine_name text);
      CREATE TABLE medicines (id uuid PRIMARY KEY, generic_name text);
      CREATE TABLE prescription_lab_tests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), prescription_id uuid);
      CREATE TABLE attendance_shifts (id uuid PRIMARY KEY, name text, code text, color_code text);
      CREATE TABLE user_shift_assignments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid,
        user_id uuid, shift_id uuid, user_type text, day_of_week int, specific_date date, effective_from date,
        effective_to date, assigned_by uuid, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
        assignment_type text, is_week_off boolean DEFAULT false, rotation_pattern jsonb, batch_id uuid,
        status text DEFAULT 'ACTIVE', approval_status text, notes text, user_role text, cancelled_by uuid,
        cancelled_at timestamptz, cancel_reason text);

      INSERT INTO user_accounts (id, username, role, status) VALUES
        ('${PATIENT_ACCOUNT}', '9000000001', 'patient', 'ACTIVE'),
        ('${DOCTOR_ACCOUNT}', 'asha@example.com', 'DOCTOR', 'ACTIVE');
      INSERT INTO patients (id, user_account_id, name) VALUES
        ('${PATIENT}', '${PATIENT_ACCOUNT}', 'Meena'), ('${OTHER_PATIENT}', NULL, 'Ravi');
      INSERT INTO doctors (id, user_account_id, name, status) VALUES ('${DOCTOR}', '${DOCTOR_ACCOUNT}', 'Asha', 'ACTIVE');
      INSERT INTO appointments (id, patient_id, doctor_id) VALUES
        ('${VISIT}', '${PATIENT_ACCOUNT}', '${DOCTOR}'), ('${OTHER_VISIT}', '${OTHER_PATIENT}', '${DOCTOR}');
      -- Meena: one under her record id, one under her account, one only through its appointment.
      INSERT INTO prescriptions (patient_id, doctor_id, appointment_id) VALUES
        ('${PATIENT}', '${DOCTOR}', NULL),
        ('${PATIENT_ACCOUNT}', '${DOCTOR}', NULL),
        (NULL, '${DOCTOR}', '${VISIT}'),
        ('${OTHER_PATIENT}', '${DOCTOR}', '${OTHER_VISIT}');
      -- Reviews and locations under both of the doctor's ids.
      INSERT INTO doctor_reviews (doctor_id, rating) VALUES ('${DOCTOR}', 5), ('${DOCTOR_ACCOUNT}', 3);
      INSERT INTO doctor_locations (doctor_id) VALUES ('${DOCTOR}'), ('${DOCTOR_ACCOUNT}');
      INSERT INTO attendance_shifts (id, name, code) VALUES ('${SHIFT}', 'Morning', 'MOR');
      INSERT INTO user_shift_assignments (tenant_id, user_id, shift_id, specific_date, effective_from, status, created_at)
        SELECT '${TENANT}', '${DOCTOR_ACCOUNT}', '${SHIFT}', d::date, d::date,
               CASE WHEN n % 3 = 0 THEN 'CANCELLED' ELSE 'ACTIVE' END, now() - (n || ' minutes')::interval
        FROM generate_series(1, 30) n, LATERAL (SELECT DATE '2026-12-01' + n AS d) x;
    `);
    // Loaded here: the first import of a module can take longer than one test may.
    await import('@/modules/prescriptions/prescriptions.controller.js');
    await import('@/modules/doctors/doctors.service.js');
    await import('@/modules/shifts/shifts.list.js');
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.end();
    await server?.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await server?.end();
  });

  const query = (more: object = {}) => ({ page: 1, limit: 25, filters: {}, tz: 'Asia/Kolkata', ...more });

  it('keeps the patient and appointment filters of paged prescriptions', async () => {
    const { prescriptionListSpec } = await import('@/modules/prescriptions/prescriptions.list.js');
    const all = await run(prescriptionListSpec({ doctorId: null }), query() as never);
    expect(all.meta.total).toBe(4);

    for (const id of [PATIENT, PATIENT_ACCOUNT]) {
      const mine = await run(prescriptionListSpec({ doctorId: null, patientId: id }), query() as never);
      expect(mine.meta.total).toBe(3);
    }
    const byVisit = await run(prescriptionListSpec({ doctorId: null, appointmentId: VISIT }), query() as never);
    expect(byVisit.meta.total).toBe(1);
    const both = await run(
      prescriptionListSpec({ doctorId: null, patientId: OTHER_PATIENT, appointmentId: VISIT }),
      query() as never,
    );
    expect(both.meta.total).toBe(0);
  });

  it('ignores blank patient and appointment parameters, like the unpaged list', async () => {
    const { PrescriptionsController } = await import('@/modules/prescriptions/prescriptions.controller.js');
    const { prescriptionsService } = await import('@/modules/prescriptions/prescriptions.service.js');
    vi.spyOn(prescriptionsService, 'completePrescriptions').mockImplementation((_, rows) =>
      Promise.resolve(rows as never),
    );
    const totalFor = async (params: object) => {
      const json = vi.fn();
      const res = { json, status: vi.fn().mockReturnThis() };
      await PrescriptionsController.getAll({ query: { paged: 'true', ...params } } as never, res as never);
      return (json.mock.calls[0]![0] as { meta: { total: number } }).meta.total;
    };
    expect(await totalFor({ patient_id: '', user_id: ' ', appointment_id: '' })).toBe(4);
    expect(await totalFor({ patient_id: '', user_id: PATIENT_ACCOUNT })).toBe(3);
  });

  it('lists a doctor once, with reviews and locations under both ids counted', async () => {
    const { doctorListSpec } = await import('@/modules/doctors/doctors.list.js');
    const res = await run(doctorListSpec, query() as never);
    expect(res.meta.total).toBe(1);
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({ total_reviews: 2, locations_count: 2 });
    expect(Number(res.rows[0]!['average_rating'])).toBe(4);
  });

  it('gives one doctor the same figures, by either id', async () => {
    const { doctorsService } = await import('@/modules/doctors/doctors.service.js');
    vi.spyOn(
      doctorsService as unknown as { fetchHospitalsForDoctors: () => Promise<Map<string, never[]>> },
      'fetchHospitalsForDoctors',
    ).mockResolvedValue(new Map());
    for (const id of [DOCTOR, DOCTOR_ACCOUNT]) {
      const doctor = await doctorsService.getDoctorById(id);
      expect(doctor).toMatchObject({ id: DOCTOR, rating: '4.0', reviews: '2', locations_count: 2 });
    }
  });

  it('pages shift history in SQL, with figures over every row', async () => {
    const { assignmentListSpec, toAssignmentRecords } = await import('@/modules/shifts/shifts.list.js');
    const page2 = await run(assignmentListSpec(TENANT), query({ page: 2, limit: 10 }) as never);
    expect(page2.rows).toHaveLength(10);
    expect(page2.meta.total).toBe(30);
    expect(page2.meta.stats).toMatchObject({ people: 1 });
    const records = toAssignmentRecords(page2.rows, new Map([[SHIFT, { name: 'Morning', code: 'MOR' }]]));
    // The rows store no role, so it comes from the directory, as in listAssignmentHistory.
    expect(records[0]).toMatchObject({
      user_name: 'Asha', user_role: 'Doctor', assignment_type: 'DAILY', shift_name: 'Morning',
    });
    expect(records[0]).not.toHaveProperty('directory_role');

    const cancelled = await run(assignmentListSpec(TENANT), query({ filters: { status: ['CANCELLED'] } }) as never);
    expect(cancelled.meta.total).toBe(10);
    const other = await run(assignmentListSpec('00000000-0000-4000-8000-000000000000'), query() as never);
    expect(other.meta.total).toBe(0);
  });
});
