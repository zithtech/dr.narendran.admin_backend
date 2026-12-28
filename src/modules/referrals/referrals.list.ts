import {
  CHANGED_AT,
  CITY_FACET,
  countDistinct,
  countWhere,
  GENDER_FACET,
  isBlank,
  type PagedListSpec,
  STATUS_FACET,
  textSort,
} from '@/shared/index.js';

/** The Referrals table. */
export const referralListSpec: PagedListSpec = {
  base: 'SELECT * FROM referrals',
  search: [
    'r.name',
    'r.phone',
    'r.email',
    'r.occupation',
    'r.city',
    'r.state',
    'r.pincode',
    'r.gender',
  ],
  facets: {
    status: STATUS_FACET,
    occupation: "NULLIF(TRIM(r.occupation), '')",
    gender: GENDER_FACET,
    city: CITY_FACET,
  },
  sorts: {
    name: textSort('r.name'),
    contact: textSort("COALESCE(NULLIF(r.phone, ''), r.email)"),
    gender: textSort('r.gender'),
    address: textSort('r.city'),
    status: STATUS_FACET,
    added: 'r.created_at',
    activity: CHANGED_AT,
  },
  orderBy: 'r.created_at DESC',
  stats: {
    occupations: countDistinct('r.occupation'),
    withoutOccupation: countWhere(isBlank('r.occupation')),
    cities: countDistinct('r.city'),
    states: countDistinct('r.state'),
    missing: countWhere(
      `${isBlank('r.phone')} OR ${isBlank('CONCAT(r.address_line_1, r.address_line_2, r.city, r.state, r.pincode)')}`,
    ),
  },
};
