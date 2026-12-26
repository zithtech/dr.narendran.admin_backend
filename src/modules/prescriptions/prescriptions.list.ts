import { countWhere, type PagedListSpec, textSort, VIEWER_TODAY } from '@/shared/index.js';

/** Prescriptions with their patient and doctor, before medicines and lab tests are added. */
export const PRESCRIPTION_LIST_SELECT = `
  SELECT 
    p.id,
    p.prescription_number,
    COALESCE(pat.id, pat_appt.id, p.patient_id) as patient_id,
    p.appointment_id,
    p.prescription_date,
    p.status,
    p.additional_notes,
    p.created_at,
    p.image_url,
    p.prescription_type,
    p.prescription_url,
    p.follow_up_days,
    p.follow_up_date,
    p.follow_up_status,
    COALESCE(
      CASE 
        WHEN NULLIF(pat.patient_id, '') IS NOT NULL AND NULLIF(pat.name, '') IS NOT NULL 
          THEN pat.name || ' (' || pat.patient_id || ')'
        WHEN NULLIF(pat.name, '') IS NOT NULL 
          THEN pat.name
        WHEN NULLIF(pat_appt.patient_id, '') IS NOT NULL AND NULLIF(pat_appt.name, '') IS NOT NULL 
          THEN pat_appt.name || ' (' || pat_appt.patient_id || ')'
        WHEN NULLIF(pat_appt.name, '') IS NOT NULL 
          THEN pat_appt.name
        WHEN appt.patient_name IS NOT NULL 
          THEN appt.patient_name
        ELSE 'Patient'
      END
    ) as patient_name,
    COALESCE(pat.patient_id, pat_appt.patient_id) as patient_code,
    COALESCE(NULLIF(pat.phone, ''), NULLIF(pat_appt.phone, ''), appt.patient_phone) as patient_phone,
    COALESCE(pat.gender, pat_appt.gender) as patient_gender,
    COALESCE(pat.date_of_birth, pat_appt.date_of_birth) as patient_dob,
    COALESCE(pat.blood_group, pat_appt.blood_group) as patient_blood_group,
    COALESCE(pat.height_cm, pat_appt.height_cm) as patient_height_cm,
    COALESCE(pat.weight_kg, pat_appt.weight_kg) as patient_weight_kg,
    COALESCE(pat.blood_pressure, pat_appt.blood_pressure) as patient_blood_pressure,
    COALESCE(pat.blood_sugar, pat_appt.blood_sugar) as patient_blood_sugar,
    COALESCE(pat.body_temperature, pat_appt.body_temperature) as patient_body_temperature,
    COALESCE(pat.custom_vitals, pat_appt.custom_vitals) as patient_custom_vitals,
    d.id as doctor_id,
    d.name as doctor_name,
    COALESCE(NULLIF(d.specialization, ''), 'General Medicine') as doctor_specialty,
    h.name as hospital_name,
    b.name as branch_name
  FROM prescriptions p
  LEFT JOIN patients pat ON (
    p.patient_id = pat.id 
    OR p.patient_id = pat.user_account_id 
    OR p.patient_id = pat.user_id
  )
  LEFT JOIN appointments appt ON p.appointment_id = appt.id
  LEFT JOIN patients pat_appt ON (
    pat.id IS NULL AND (
      appt.patient_id = pat_appt.id 
      OR appt.patient_id = pat_appt.user_account_id 
      OR appt.patient_id = pat_appt.user_id
    )
  )
  LEFT JOIN doctors d ON p.doctor_id = d.id
  LEFT JOIN hospitals h ON d.hospital_id = h.id
  LEFT JOIN hospital_branches b ON d.branch_id = b.id`;

const NUMBER = "COALESCE(NULLIF(TRIM(r.prescription_number), ''), '#' || UPPER(LEFT(r.id::text, 8)))";
const DOCTOR = `CASE WHEN COALESCE(r.doctor_name, '') = '' THEN 'Dr. Narendran'
  ELSE 'Dr. ' || REGEXP_REPLACE(r.doctor_name, '^Dr\\.\\s*', '', 'i') END`;
const DIAGNOSIS = "COALESCE(NULLIF(TRIM(r.additional_notes), ''), 'General consultation')";
const STATUS = "LOWER(COALESCE(NULLIF(r.status, ''), 'active'))";
const MEDICINE_COUNT =
  '(SELECT COUNT(*) FROM prescription_medicines pm WHERE pm.prescription_id = r.id)';

const FOLLOW_UP_OPEN = `r.follow_up_date IS NOT NULL AND ${STATUS} = 'active'
  AND LOWER(COALESCE(r.follow_up_status, '')) <> 'completed'`;

/** Every id a patient's records may be filed under: patients id, login account, users id. */
const patientKeys = (param: string) => `ARRAY(
  SELECT ${param}::text
  UNION SELECT px.id::text FROM patients px
        WHERE px.id::text = ${param} OR px.user_account_id::text = ${param} OR px.user_id::text = ${param}
  UNION SELECT px.user_account_id::text FROM patients px
        WHERE (px.id::text = ${param} OR px.user_account_id::text = ${param} OR px.user_id::text = ${param})
          AND px.user_account_id IS NOT NULL
  UNION SELECT px.user_id::text FROM patients px
        WHERE (px.id::text = ${param} OR px.user_account_id::text = ${param} OR px.user_id::text = ${param})
          AND px.user_id IS NOT NULL
)`;

export interface PrescriptionListScope {
  /** Limits the table to one doctor. */
  doctorId: string | null;
  /** One patient, by any of their ids (the `patient_id` or `user_id` query). */
  patientId?: string | null | undefined;
  /** One appointment. */
  appointmentId?: string | null | undefined;
}

/** The Prescriptions table, narrowed like the unpaged list by doctor, patient and appointment. */
export const prescriptionListSpec = ({
  doctorId,
  patientId = null,
  appointmentId = null,
}: PrescriptionListScope): PagedListSpec => ({
  base: `${PRESCRIPTION_LIST_SELECT}
    WHERE ($1::text IS NULL OR p.doctor_id::text = $1)
      AND ($2::text IS NULL OR p.patient_id::text = ANY(${patientKeys('$2')})
                            OR appt.patient_id::text = ANY(${patientKeys('$2')}))
      AND ($3::text IS NULL OR p.appointment_id::text = $3)`,
  params: [doctorId, patientId, appointmentId],
  search: [
    'r.id',
    NUMBER,
    'r.patient_name',
    'r.patient_phone',
    DOCTOR,
    'r.doctor_specialty',
    DIAGNOSIS,
    `(SELECT STRING_AGG(CONCAT_WS(E'\\n', pm.medicine_name, m.generic_name), E'\\n')
        FROM prescription_medicines pm LEFT JOIN medicines m ON pm.medicine_id = m.id
       WHERE pm.prescription_id = r.id)`,
  ],
  facets: {
    doctor: DOCTOR,
    type: "CASE WHEN LOWER(COALESCE(r.prescription_type, '')) = 'upload' THEN 'UPLOAD' ELSE 'SYSTEM' END",
    labs: `CASE WHEN EXISTS (SELECT 1 FROM prescription_lab_tests t WHERE t.prescription_id = r.id)
      THEN 'LABS' ELSE 'NONE' END`,
  },
  date: 'r.prescription_date',
  monthFacet: null,
  tabs: {
    active: `${STATUS} = 'active'`,
    completed: `${STATUS} = 'completed'`,
    expired: `${STATUS} = 'expired'`,
    cancelled: `${STATUS} = 'cancelled'`,
  },
  sorts: {
    patient: textSort('r.patient_name'),
    number: 'r.prescription_date',
    doctor: textSort(DOCTOR),
    diagnosis: textSort(DIAGNOSIS),
    medicines: MEDICINE_COUNT,
    follow_up: 'r.follow_up_date',
    status: STATUS,
  },
  orderBy: 'r.prescription_date DESC, r.created_at DESC',
  stats: {
    thisMonth: countWhere(
      `TO_CHAR(r.prescription_date, 'YYYY-MM') = TO_CHAR(${VIEWER_TODAY}, 'YYYY-MM')`,
    ),
    followUpsOverdue: countWhere(`${FOLLOW_UP_OPEN} AND r.follow_up_date < ${VIEWER_TODAY}`),
    followUpsSoon: countWhere(
      `${FOLLOW_UP_OPEN} AND r.follow_up_date BETWEEN ${VIEWER_TODAY} AND ${VIEWER_TODAY} + 7`,
    ),
    medicines: `SUM(${MEDICINE_COUNT})`,
  },
});
