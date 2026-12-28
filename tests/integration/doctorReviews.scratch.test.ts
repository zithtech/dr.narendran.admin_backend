import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Ratings & Reviews for the patient and doctor logins, against real SQL: a patient rates a
 * completed visit, sees it on their appointments and in My Reviews; the doctor sees only
 * their own reviews, whichever id the appointment stored for them.
 *
 * Skipped unless SCRATCH_DATABASE_URL points at a Postgres the test may create a database in.
 */
const ADMIN_URL = process.env['SCRATCH_DATABASE_URL'];
const DB = `doctor_reviews_test_${process.pid}`;

const PATIENT_ACCOUNT = '10000000-0000-4000-8000-000000000001';
const PATIENT = '10000000-0000-4000-8000-000000000002';
const OTHER_PATIENT_ACCOUNT = '10000000-0000-4000-8000-000000000003';
const DOCTOR_ACCOUNT = '20000000-0000-4000-8000-000000000001';
const DOCTOR = '20000000-0000-4000-8000-000000000002';
const OTHER_DOCTOR_ACCOUNT = '20000000-0000-4000-8000-000000000003';
const OTHER_DOCTOR = '20000000-0000-4000-8000-000000000004';
// Visits of the patient: stored with the doctor's account id, the doctor record id, and one
// not yet completed; and one visit of the patient with the other doctor.
const VISIT_BY_ACCOUNT = '30000000-0000-4000-8000-000000000001';
const VISIT_BY_RECORD = '30000000-0000-4000-8000-000000000002';
const VISIT_OPEN = '30000000-0000-4000-8000-000000000003';
const VISIT_OTHER_DOCTOR = '30000000-0000-4000-8000-000000000004';

const ROLES: Record<string, 'patient' | 'doctor'> = {
  [PATIENT_ACCOUNT]: 'patient',
  [OTHER_PATIENT_ACCOUNT]: 'patient',
  [DOCTOR_ACCOUNT]: 'doctor',
  [OTHER_DOCTOR_ACCOUNT]: 'doctor',
};

vi.mock('@/modules/users/users.repository.js', () => ({
  findAuthContextById: vi.fn((id: string) =>
    Promise.resolve(ROLES[id] ? { id, email: `${id}@example.com`, role: ROLES[id], tokenVersion: 0 } : null),
  ),
}));
vi.mock('@/modules/notifications/notification.service.js', () => ({
  notificationService: { sendToUser: vi.fn(() => Promise.resolve()) },
}));

describe.skipIf(!ADMIN_URL)('Ratings & Reviews for patients and doctors', () => {
  let server: pg.Client;
  let db: pg.Pool;
  let as: (id: string) => { get: (url: string) => request.Test; post: (url: string) => request.Test; put: (url: string) => request.Test };

  beforeAll(async () => {
    server = new pg.Client({ connectionString: ADMIN_URL });
    await server.connect();
    await server.query(`CREATE DATABASE ${DB}`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DB}`;
    vi.stubEnv('TEST_DATABASE_URL', url.toString());
    vi.resetModules();
    ({ pool: db } = await import('@/db/pool.js'));
    await db.query(`
      CREATE TABLE user_accounts (id uuid PRIMARY KEY, username text, role text,
        created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
      CREATE TABLE users (id uuid PRIMARY KEY, mobile_number text);
      CREATE TABLE doctors (id uuid PRIMARY KEY, user_account_id uuid, name text, phone text,
        specialization text, profile_image_url text, qualification text, clinic_address text,
        hospital_id uuid, branch_id uuid);
      CREATE TABLE hospitals (id uuid PRIMARY KEY, name text);
      CREATE TABLE hospital_branches (id uuid PRIMARY KEY, name text);
      CREATE TABLE patients (id uuid PRIMARY KEY, user_account_id uuid, name text, phone text,
        email text, patient_id text, patient_code text, user_id uuid);
      CREATE TABLE prescriptions (id uuid PRIMARY KEY, appointment_id uuid, prescription_number text,
        created_at timestamptz DEFAULT now());
      CREATE TABLE appointments (id uuid PRIMARY KEY, patient_id uuid, doctor_id uuid, slot_id uuid,
        scheduled_start timestamptz, scheduled_end timestamptz, token_number text, purpose text,
        patient_note text, patient_name text, patient_phone text, status text,
        reschedule_reason text, cancellation_reason text, cancelled_by text,
        created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    `);
    // doctor_reviews exactly as the migration creates it, foreign keys included.
    const migration = await import('../../migrations/1801700000000_create_doctor_reviews_table.js');
    const statements: string[] = [];
    await migration.up({ sql: (q: string) => statements.push(q) } as unknown as Parameters<typeof migration.up>[0]);
    for (const q of statements) await db.query(q);
    const { buildApp } = await import('@/http/app.js');
    const { signAccessToken } = await import('@/modules/auth/tokens.js');
    const app = buildApp();
    as = (id) => {
      const auth = `Bearer ${signAccessToken({ sub: id, email: `${id}@example.com`, role: ROLES[id]!, tokenVersion: 0 })}`;
      return {
        get: (u) => request(app).get(u).set('Authorization', auth),
        post: (u) => request(app).post(u).set('Authorization', auth),
        put: (u) => request(app).put(u).set('Authorization', auth),
      };
    };
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.end();
    await server?.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await server?.end();
  });

  beforeEach(async () => {
    await db.query(`
      TRUNCATE doctor_reviews, appointments, patients, doctors, user_accounts CASCADE;
      INSERT INTO user_accounts (id, username, role) VALUES
        ('${PATIENT_ACCOUNT}', '9000000001', 'patient'), ('${OTHER_PATIENT_ACCOUNT}', '9000000002', 'patient'),
        ('${DOCTOR_ACCOUNT}', '9100000001', 'doctor'), ('${OTHER_DOCTOR_ACCOUNT}', '9100000002', 'doctor');
      INSERT INTO doctors (id, user_account_id, name) VALUES
        ('${DOCTOR}', '${DOCTOR_ACCOUNT}', 'Asha'), ('${OTHER_DOCTOR}', '${OTHER_DOCTOR_ACCOUNT}', 'Ravi');
      INSERT INTO patients (id, user_account_id, name) VALUES ('${PATIENT}', '${PATIENT_ACCOUNT}', 'Meena Kumar');
      INSERT INTO appointments (id, patient_id, doctor_id, status, scheduled_start, scheduled_end, token_number) VALUES
        ('${VISIT_BY_ACCOUNT}', '${PATIENT_ACCOUNT}', '${DOCTOR_ACCOUNT}', 'completed', now() - interval '3 days', now() - interval '3 days', '04'),
        ('${VISIT_BY_RECORD}', '${PATIENT}', '${DOCTOR}', 'completed', now() - interval '2 days', now() - interval '2 days', '05'),
        ('${VISIT_OPEN}', '${PATIENT}', '${DOCTOR}', 'scheduled', now() + interval '2 days', now() + interval '2 days', '06'),
        ('${VISIT_OTHER_DOCTOR}', '${PATIENT}', '${OTHER_DOCTOR}', 'completed', now() - interval '1 day', now() - interval '1 day', '07');
    `);
  });

  const rate = (appointment: string, rating: number, extra: object = {}) =>
    as(PATIENT_ACCOUNT).post('/api/patient/reviews').send({ appointment_id: appointment, rating, ...extra });

  it('lets the patient rate a completed visit once, whichever doctor id it stored', async () => {
    expect((await rate(VISIT_BY_ACCOUNT, 5, { communication_rating: 4 })).status).toBe(201);
    expect((await rate(VISIT_BY_RECORD, 3)).status).toBe(201);
    expect((await rate(VISIT_BY_RECORD, 4)).status).toBe(409);
    expect((await rate(VISIT_OPEN, 4)).status).toBe(400);

    // Filed under the doctor record and the patient's account, whichever ids the visits stored.
    const { rows } = await db.query('SELECT DISTINCT doctor_id, patient_id FROM doctor_reviews');
    expect(rows).toEqual([{ doctor_id: DOCTOR, patient_id: PATIENT_ACCOUNT }]);
  });

  it('refuses another patient', async () => {
    const res = await as(OTHER_PATIENT_ACCOUNT)
      .post('/api/patient/reviews')
      .send({ appointment_id: VISIT_BY_RECORD, rating: 5 });
    expect(res.status).toBe(403);
  });

  it('accepts a patient record linked only by the older user_id', async () => {
    await db.query(`UPDATE patients SET user_account_id = NULL, user_id = '${PATIENT_ACCOUNT}' WHERE id = '${PATIENT}'`);
    const eligible = await as(PATIENT_ACCOUNT).get(`/api/patient/reviews/eligibility/${VISIT_BY_RECORD}`);
    expect(eligible.body.data).toMatchObject({ eligible: true });
    expect((await rate(VISIT_BY_RECORD, 4)).status).toBe(201);
    const { rows } = await db.query('SELECT patient_id FROM doctor_reviews');
    expect(rows).toEqual([{ patient_id: PATIENT_ACCOUNT }]);

    const { reviewsService } = await import('@/modules/reviews/reviews.service.js');
    const listed = await reviewsService.getAdminReviews({ page: 1, limit: 10, search: 'Meena' });
    expect(listed.reviews).toEqual([expect.objectContaining({ patient_name: 'Meena Kumar' })]);
    expect(listed.totalCount).toBe(1);
    expect((await as(PATIENT_ACCOUNT).get('/api/patient/reviews')).body.data).toHaveLength(1);
  });

  it('ignores an old user_id once the record is linked to another account', async () => {
    await db.query(`UPDATE patients SET user_id = '${OTHER_PATIENT_ACCOUNT}' WHERE id = '${PATIENT}'`);
    const res = await as(OTHER_PATIENT_ACCOUNT)
      .post('/api/patient/reviews')
      .send({ appointment_id: VISIT_BY_RECORD, rating: 1 });
    expect(res.status).toBe(403);
    expect((await rate(VISIT_BY_RECORD, 5)).status).toBe(201);
  });

  it('shows the review on the patient’s appointments and in My Reviews', async () => {
    await rate(VISIT_BY_RECORD, 4);
    // The service behind GET /api/patient-portal/appointments (its route also checks RBAC).
    const { patientPortalService } = await import('@/modules/patient_portal/patient_portal.service.js');
    const history = await patientPortalService.getMyAppointments(PATIENT_ACCOUNT, 'history');
    const byId = Object.fromEntries(history.map((a) => [a.id, a]));
    expect(byId[VISIT_BY_RECORD]?.review).toMatchObject({ rating: 4, status: 'ACTIVE', canEdit: true });
    expect(byId[VISIT_BY_ACCOUNT]?.review).toBeUndefined();

    const mine = await as(PATIENT_ACCOUNT).get('/api/patient/reviews');
    expect(mine.body.data).toHaveLength(1);
    expect(mine.body.data[0]).toMatchObject({ rating: 4, doctor_name: 'Asha', can_edit: true });
  });

  it('gives the doctor only their own active reviews, with figures and masked names', async () => {
    await rate(VISIT_BY_ACCOUNT, 5, { communication_rating: 4, review_comment: 'Very kind' });
    await rate(VISIT_BY_RECORD, 3, { communication_rating: 2 });
    await rate(VISIT_OTHER_DOCTOR, 1);

    const res = await as(DOCTOR_ACCOUNT).get('/api/doctor/reviews?paged=true&sortBy=rating&sortOrder=desc');
    expect(res.status).toBe(200);
    expect(res.body.data.map((r: { rating: number }) => r.rating)).toEqual([5, 3]);
    expect(res.body.data[0]).toMatchObject({ patientName: 'Meena K.', comment: 'Very kind', tokenNumber: '04' });
    expect(res.body.data[0]).not.toHaveProperty('patientNameRaw');
    expect(res.body.meta.stats).toMatchObject({ average: 4, star5: 1, star3: 1, communication: 3 });

    await db.query(`UPDATE doctor_reviews SET status = 'HIDDEN' WHERE appointment_id = '${VISIT_BY_ACCOUNT}'`);
    const after = await as(DOCTOR_ACCOUNT).get('/api/doctor/reviews?paged=true');
    expect(after.body.meta.total).toBe(1);

    const filtered = await as(DOCTOR_ACCOUNT).get(
      `/api/doctor/reviews?paged=true&filters=${encodeURIComponent(JSON.stringify({ rating: ['5'] }))}`,
    );
    expect(filtered.body.meta.total).toBe(0);

    const other = await as(OTHER_DOCTOR_ACCOUNT).get('/api/doctor/reviews?paged=true');
    expect(other.body.data.map((r: { rating: number }) => r.rating)).toEqual([1]);
  });

  it('is only for doctors', async () => {
    expect((await as(PATIENT_ACCOUNT).get('/api/doctor/reviews?paged=true')).status).toBe(403);
  });

  it('lists a doctor’s public reviews with only public fields', async () => {
    await rate(VISIT_BY_RECORD, 4, { review_comment: 'Good', waiting_time_rating: 3 });
    const res = await as(OTHER_PATIENT_ACCOUNT).get(`/api/doctors/${DOCTOR}/reviews`);
    expect(res.status).toBe(200);
    expect(res.body.data.totalReviews).toBe(1);
    expect(res.body.data.reviews).toHaveLength(1);
    const [review] = res.body.data.reviews;
    expect(Object.keys(review).sort()).toEqual([
      'communication_rating', 'created_at', 'experience_rating', 'id', 'patient_name',
      'professionalism_rating', 'rating', 'review_comment', 'satisfaction_rating', 'status',
      'updated_at', 'waiting_time_rating',
    ]);
    expect(review).toMatchObject({ patient_name: 'Meena K.', rating: 4, review_comment: 'Good', waiting_time_rating: 3 });
    expect(JSON.stringify(res.body)).not.toContain('Meena Kumar');
    expect((await as(PATIENT_ACCOUNT).get('/api/doctors/not-a-uuid/reviews')).status).toBe(404);
  });
});
