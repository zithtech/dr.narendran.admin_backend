import {
  countWhere,
  firstFilled,
  type PagedListSpec,
  textSort,
  VIEWER_TODAY,
} from '@/shared/index.js';

/** Appointments with their patient, doctor and place, as the admin lists show them. */
export const ADMIN_APPOINTMENT_SELECT = `
    SELECT 
      a.id,
      a.patient_id AS "patientId",
      COALESCE(CASE WHEN p.patient_id IS NOT NULL AND p.patient_id != '' THEN p.name || ' (' || p.patient_id || ')' ELSE p.name END, a.patient_name, 'Patient') AS "patientName",
      COALESCE(p.phone, a.patient_phone, '') AS "patientPhone",
      p.email AS "patientEmail",
      p.gender AS "patientGender",
      p.date_of_birth AS "patientDob",
      a.doctor_id AS "doctorId",
      COALESCE(d.name, 'Doctor') AS "doctorName",
      d.specialization AS "doctorSpecialty",
      d.phone AS "doctorPhone",
      d.email AS "doctorEmail",
      hb.name AS "branchName",
      h.name AS "hospitalName",
      a.slot_id AS "slotId",
      a.scheduled_start AS "scheduledStart",
      a.scheduled_end AS "scheduledEnd",
      a.token_number AS "tokenNumber",
      a.purpose,
      a.patient_note AS "patientNote",
      a.status,
      a.reschedule_reason AS "rescheduleReason",
      a.cancellation_reason AS "cancellationReason",
      a.cancelled_by AS "cancelledBy",
      a.created_at AS "createdAt",
      a.updated_at AS "updatedAt"
    FROM appointments a
    -- One doctor, one patient and one place per appointment: joins on "x OR y" gave a row
    -- for each match, e.g. one under the doctor's branch and one under the patient's.
    -- An appointment stores the doctors/patients id or the login account id.
    LEFT JOIN LATERAL (
      SELECT * FROM doctors dx
      WHERE dx.id = a.doctor_id OR dx.user_account_id = a.doctor_id
      ORDER BY (dx.id = a.doctor_id) DESC
      LIMIT 1
    ) d ON true
    LEFT JOIN LATERAL (
      SELECT * FROM patients px
      WHERE px.id = a.patient_id OR px.user_account_id = a.patient_id
      ORDER BY (px.id = a.patient_id) DESC
      LIMIT 1
    ) p ON true
    -- The visit is at the doctor's place; the patient's is used only when the doctor has none,
    -- and branch and hospital come from the same one so that they agree.
    LEFT JOIN LATERAL (
      SELECT CASE WHEN d.branch_id IS NOT NULL OR d.hospital_id IS NOT NULL
               THEN d.branch_id ELSE p.branch_id END AS branch_id,
             CASE WHEN d.branch_id IS NOT NULL OR d.hospital_id IS NOT NULL
               THEN d.hospital_id ELSE p.hospital_id END AS hospital_id
    ) place ON true
    LEFT JOIN hospital_branches hb ON hb.id = place.branch_id
    LEFT JOIN hospitals h ON h.id = COALESCE(place.hospital_id, hb.hospital_id)`;

const DOCTOR = `CASE WHEN r."doctorName" LIKE 'Dr.%' THEN r."doctorName" ELSE 'Dr. ' || r."doctorName" END`;
const TOKEN = `CASE WHEN COALESCE(r."tokenNumber", '') = '' THEN '#01'
  WHEN TRIM(r."tokenNumber") LIKE '#%' THEN TRIM(r."tokenNumber") ELSE '#' || TRIM(r."tokenNumber") END`;
const PURPOSE = `COALESCE(NULLIF(r.purpose, ''), 'Consultation')`;

/** Days are counted in the clinic's time zone, whatever the viewer's is. */
const DAY = `(r."scheduledStart" AT TIME ZONE 'Asia/Kolkata')::date`;
const TODAY = "(NOW() AT TIME ZONE 'Asia/Kolkata')::date";
const THIS_MONTH = `date_trunc('month', ${DAY}) = date_trunc('month', ${TODAY})`;
const OPEN = "r.status IN ('scheduled', 'confirmed', 'rescheduled')";
const AHEAD = `${OPEN} AND r."scheduledStart" >= NOW()`;

/** The Appointments table; `doctorId` limits it to one doctor, `patientId` to one patient. */
export const appointmentListSpec = (
  doctorId: string | null,
  patientId: string | null,
): PagedListSpec => ({
  base: `${ADMIN_APPOINTMENT_SELECT}
    WHERE ($1::text IS NULL OR a.doctor_id::text = $1 OR d.id::text = $1 OR d.user_account_id::text = $1)
      AND ($2::text IS NULL OR a.patient_id::text = $2 OR p.id::text = $2 OR p.user_account_id::text = $2)`,
  params: [doctorId, patientId],
  search: ['r."patientName"', 'r."patientPhone"', DOCTOR, TOKEN, PURPOSE],
  facets: {
    status: 'r.status',
    doctor: DOCTOR,
    branch: `COALESCE(NULLIF(r."branchName", ''), NULLIF(r."hospitalName", ''), 'Main Clinic')`,
    // By the month it was booked, while the date range is about the visit.
    added: `TO_CHAR(r."createdAt" AT TIME ZONE {{tz}}::text, 'YYYY-MM')`,
  },
  date: 'r."scheduledStart"',
  monthFacet: null,
  sorts: {
    patient: textSort('r."patientName"'),
    contact: textSort(firstFilled('r."patientPhone"', 'r."patientEmail"')),
    doctor: textSort(DOCTOR),
    schedule: 'r."scheduledStart"',
    token: `NULLIF(REGEXP_REPLACE(${TOKEN}, '\\D', '', 'g'), '')::numeric`,
    status: 'r.status',
    location: textSort(`COALESCE(NULLIF(r."hospitalName", ''), r."branchName")`),
    purpose: textSort(PURPOSE),
    profile: `COALESCE(EXTRACT(YEAR FROM AGE(${VIEWER_TODAY}, r."patientDob")), -1)`,
  },
  orderBy: 'r."scheduledStart" DESC',
  stats: {
    thisMonth: countWhere(THIS_MONTH),
    today: countWhere(`${DAY} = ${TODAY} AND r.status <> 'cancelled'`),
    todayAhead: countWhere(`${AHEAD} AND ${DAY} = ${TODAY}`),
    upcoming: countWhere(AHEAD),
    nextWeek: countWhere(`${AHEAD} AND r."scheduledStart" < NOW() + INTERVAL '7 days'`),
    completedThisMonth: countWhere(`r.status = 'completed' AND ${THIS_MONTH}`),
    overdue: countWhere(`${OPEN} AND r."scheduledStart" < NOW()`),
  },
});
