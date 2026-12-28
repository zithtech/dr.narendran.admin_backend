import {
  CHANGED_AT,
  countDistinct,
  countWhere,
  firstFilled,
  type PagedListSpec,
  STATUS_FACET,
  textSort,
} from '@/shared/index.js';

/** Every doctor with their hospital, branch, rating and number of practice locations. */
export const DOCTOR_LIST_SELECT = `
  SELECT
    d.id,
    d.doctor_code,
    d.name,
    d.phone,
    d.email,
    d.specialization,
    d.status,
    d.user_account_id,
    d.hospital_id,
    d.branch_id,
    d.medical_registration_number,
    h.name as hospital_name,
    b.name as branch_name,
    d.qualification as qualifications,
    d.years_of_experience as experience_years,
    NULL::text as clinic_name,
    d.clinic_address,
    d.address_line_1,
    d.address_line_2,
    d.city,
    d.state,
    d.pincode,
    d.profile_image_url,
    d.podcast_url,
    d.gender,
    d.created_at,
    d.updated_at,
    dr_stats.average_rating,
    COALESCE(dr_stats.total_reviews, 0) AS total_reviews,
    COALESCE(loc_stats.count, 0) AS locations_count
  FROM doctors d
  LEFT JOIN hospitals h ON d.hospital_id = h.id
  LEFT JOIN hospital_branches b ON d.branch_id = b.id
  -- Rows may be filed under the doctor record or the doctor's account id: one total per
  -- doctor over both, so a doctor with rows under each still comes back once.
  LEFT JOIN LATERAL (
    SELECT
      ROUND(AVG(rv.rating)::numeric, 1) AS average_rating,
      COUNT(*)::int AS total_reviews
    FROM doctor_reviews rv
    WHERE rv.status = 'ACTIVE'
      AND (rv.doctor_id = d.id OR (d.user_account_id IS NOT NULL AND rv.doctor_id = d.user_account_id))
  ) dr_stats ON true
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS count
    FROM doctor_locations dl
    WHERE dl.doctor_id = d.id OR (d.user_account_id IS NOT NULL AND dl.doctor_id = d.user_account_id)
  ) loc_stats ON true`;

/** The API writes every name with the title. */
const NAME = "CASE WHEN r.name LIKE 'Dr.%' THEN r.name ELSE 'Dr. ' || r.name END";
const ACTIVE = "UPPER(COALESCE(NULLIF(r.status, ''), 'ACTIVE')) = 'ACTIVE'";
const HOSPITAL = "COALESCE(NULLIF(r.hospital_name, ''), 'Unknown hospital')";

/** The Doctors and Location Management tables; they differ in filters, figures and columns. */
export const doctorListSpec: PagedListSpec = {
  base: DOCTOR_LIST_SELECT,
  search: [
    'r.doctor_code',
    NAME,
    'r.specialization',
    'r.hospital_name',
    'r.branch_name',
    'r.email',
    'r.phone',
    'r.medical_registration_number',
    'r.podcast_url',
    'r.address_line_1',
    'r.city',
    'r.state',
    'r.pincode',
    'r.clinic_address',
  ],
  facets: {
    specialization: "COALESCE(NULLIF(TRIM(r.specialization), ''), 'General')",
    hospital: HOSPITAL,
    branch: "COALESCE(NULLIF(r.branch_name, ''), 'No specific branch')",
    account: "CASE WHEN r.user_account_id IS NULL THEN 'unlinked' ELSE 'linked' END",
    status: STATUS_FACET,
  },
  sorts: {
    name: textSort(NAME),
    contact: textSort(firstFilled('r.phone', 'r.email')),
    specialization: textSort('r.specialization'),
    hospital: textSort('r.hospital_name'),
    experience: 'COALESCE(r.experience_years, -1)',
    status: STATUS_FACET,
    activity: CHANGED_AT,
  },
  orderBy: 'r.created_at DESC',
  stats: {
    hospitals: countDistinct('r.hospital_id'),
    withAccount: countWhere('r.user_account_id IS NOT NULL'),
  },
};

/** Location Management shows a doctor without a specialization as General Medicine. */
const LOCATION_SPECIALIZATION =
  "COALESCE(NULLIF(TRIM(r.specialization), ''), 'General Medicine')";

export const doctorLocationListSpec: PagedListSpec = {
  base: DOCTOR_LIST_SELECT,
  search: [NAME, 'r.doctor_code', 'r.specialization', 'r.phone', 'r.email', 'r.hospital_name'],
  facets: {
    specialization: LOCATION_SPECIALIZATION,
    locations:
      "CASE r.locations_count WHEN 0 THEN 'none' WHEN 1 THEN 'one' ELSE 'several' END",
    status: `CASE WHEN ${ACTIVE} THEN 'ACTIVE' ELSE 'INACTIVE' END`,
    hospital: HOSPITAL,
  },
  sorts: {
    name: textSort(NAME),
    contact: textSort(firstFilled('r.phone', 'r.email')),
    specialization: textSort(LOCATION_SPECIALIZATION),
    hospital: textSort('r.hospital_name'),
    locations: 'r.locations_count',
    status: `CASE WHEN ${ACTIVE} THEN 0 ELSE 1 END`,
  },
  orderBy: 'r.created_at DESC',
  stats: {
    active: countWhere(ACTIVE),
    locations: 'SUM(r.locations_count)',
    withLocation: countWhere('r.locations_count > 0'),
    several: countWhere('r.locations_count > 1'),
    most: 'MAX(r.locations_count)',
  },
  texts: {
    most: `(ARRAY_AGG(${NAME} ORDER BY r.locations_count DESC, r.created_at DESC)
            FILTER (WHERE r.locations_count > 0))[1]`,
  },
};
