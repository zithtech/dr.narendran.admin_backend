import {
  BLOOD_FACET,
  CHANGED_AT,
  countDistinct,
  countWhere,
  firstFilled,
  GENDER_FACET,
  isBlank,
  type PagedListSpec,
  STATUS_FACET,
  textSort,
  VIEWER_TODAY,
} from '@/shared/index.js';

/** Completed years; -1 without a date of birth. */
const AGE = `COALESCE(EXTRACT(YEAR FROM AGE(${VIEWER_TODAY}, r.date_of_birth)), -1)`;

const INCOMPLETE = countWhere(
  ['r.phone', 'r.email', 'r.date_of_birth', 'r.gender', 'r.blood_group'].map(isBlank).join(' OR '),
);

/** The All Patients table. */
export const patientListSpec: PagedListSpec = {
  base: `
    SELECT p.*, h.name AS hospital_name, b.name AS branch_name
      FROM patients p
      LEFT JOIN hospitals h ON p.hospital_id = h.id
      LEFT JOIN hospital_branches b ON p.branch_id = b.id`,
  search: [
    'r.patient_code',
    'r.patient_id',
    'r.legacy_patient_code',
    'r.name',
    'r.email',
    'r.phone',
    'r.hospital_name',
    'r.branch_name',
    'r.address_line_1',
    'r.city',
    'r.state',
    'r.pincode',
    'r.address',
  ],
  facets: {
    hospital: "COALESCE(NULLIF(r.hospital_name, ''), 'Unknown hospital')",
    branch: "COALESCE(NULLIF(r.branch_name, ''), 'No specific branch')",
    gender: GENDER_FACET,
    blood: BLOOD_FACET,
    status: STATUS_FACET,
  },
  sorts: {
    name: textSort('r.name'),
    contact: textSort(firstFilled('r.phone', 'r.email')),
    hospital: textSort('r.hospital_name'),
    profile: AGE,
    blood: textSort('r.blood_group'),
    status: STATUS_FACET,
    activity: CHANGED_AT,
  },
  orderBy: 'r.created_at DESC',
  stats: { hospitals: countDistinct('r.hospital_id'), incomplete: INCOMPLETE },
};

const LAST_VISIT = `(SELECT MAX(v ->> 'visit_date')
   FROM jsonb_array_elements(p.previous_visits) v
  WHERE v ->> 'visit_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')`;

/** The Existing Patients table, of one tenant when the login belongs to one. */
export const existingPatientListSpec = (tenantId: string | null): PagedListSpec => ({
  base: `
    SELECT p.id, p.patient_id, p.name, p.phone, p.email, p.date_of_birth, p.gender, p.blood_group,
           p.address, p.address_line_1, p.address_line_2, p.city, p.state, p.pincode, p.status,
           p.created_at, p.updated_at,
           COALESCE(jsonb_array_length(p.previous_visits), 0)::int AS total_previous_visits,
           ${LAST_VISIT} AS last_visit_date,
           p.previous_visits AS _visits
      FROM patients p
     WHERE (p.is_existing_patient = TRUE OR jsonb_array_length(p.previous_visits) > 0)
       AND ($1::uuid IS NULL OR p.tenant_id = $1::uuid)`,
  params: [tenantId],
  search: [
    'r.name',
    'r.patient_id',
    'r.phone',
    'r.email',
    // Also by the doctor, department or diagnosis of a past visit.
    `(SELECT STRING_AGG(CONCAT_WS(E'\\n', v ->> 'diagnosis', v ->> 'doctor_name', v ->> 'department'), E'\\n')
        FROM jsonb_array_elements(r._visits) v)`,
  ],
  facets: { gender: GENDER_FACET, blood: BLOOD_FACET, status: STATUS_FACET },
  sorts: {
    name: textSort('r.name'),
    contact: textSort(firstFilled('r.phone', 'r.email')),
    profile: AGE,
    blood: textSort('r.blood_group'),
    visits: 'r.total_previous_visits',
    last_visit_date: "COALESCE(r.last_visit_date, '')",
    status: STATUS_FACET,
  },
  orderBy: "COALESCE(r.last_visit_date, TO_CHAR(r.created_at, 'YYYY-MM-DD')) DESC, r.created_at DESC",
  stats: {
    visits: 'SUM(r.total_previous_visits)',
    withoutVisits: countWhere('r.total_previous_visits = 0'),
    visitedThisMonth: countWhere(
      `LEFT(r.last_visit_date, 7) = TO_CHAR(${VIEWER_TODAY}, 'YYYY-MM')`,
    ),
    incomplete: INCOMPLETE,
  },
});
