import {
  CHANGED_AT,
  countDistinct,
  countWhere,
  isBlank,
  type PagedListSpec,
  STATUS_FACET,
  textSort,
} from '@/shared/index.js';

/** The Alliances table. */
export const allianceDoctorListSpec: PagedListSpec = {
  base: 'SELECT * FROM alliance_doctors',
  search: [
    'r.name',
    'r.category',
    'r.specialization',
    'r.qualification',
    'r.hospital_clinic_name',
    'r.mobile_number',
    'r.alternate_mobile_number',
    'r.email',
    'r.city',
    'r.district',
    'r.state',
    'r.registration_number',
  ],
  facets: {
    category: "NULLIF(TRIM(r.category), '')",
    specialization: "NULLIF(TRIM(r.specialization), '')",
    status: STATUS_FACET,
  },
  sorts: {
    name: textSort('r.name'),
    contact: textSort("COALESCE(NULLIF(r.mobile_number, ''), r.email)"),
    specialization: textSort('r.specialization'),
    hospital_clinic_name: textSort('r.hospital_clinic_name'),
    status: STATUS_FACET,
    activity: CHANGED_AT,
  },
  orderBy: 'r.created_at DESC',
  stats: {
    specializations: countDistinct('r.specialization'),
    categories: countDistinct('r.category'),
    hospitals: countDistinct('r.hospital_clinic_name'),
    withoutHospital: countWhere(isBlank('r.hospital_clinic_name')),
    missing: countWhere(`${isBlank('r.mobile_number')} OR ${isBlank('r.email')}`),
  },
};
