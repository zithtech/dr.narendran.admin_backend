import {
  CHANGED_AT,
  CITY_FACET,
  countDistinct,
  countWhere,
  isBlank,
  type PagedListSpec,
  STATUS_FACET,
  textSort,
} from '@/shared/index.js';

/** The Linked Medicals table. */
export const linkedMedicalListSpec: PagedListSpec = {
  base: 'SELECT * FROM linked_medicals',
  search: ['r.name', 'r.city', 'r.phone', 'r.state', 'r.email'],
  facets: { status: STATUS_FACET, city: CITY_FACET },
  sorts: {
    name: textSort('r.name'),
    contact: textSort("COALESCE(NULLIF(r.phone, ''), r.email)"),
    address: textSort('r.city'),
    status: STATUS_FACET,
    added: 'r.created_at',
    activity: CHANGED_AT,
  },
  orderBy: 'r.created_at DESC',
  stats: {
    cities: countDistinct('r.city'),
    states: countDistinct('r.state'),
    withHours: countWhere("COALESCE(r.start_time, '') <> '' AND COALESCE(r.end_time, '') <> ''"),
    missing: countWhere(
      `${isBlank('r.phone')} OR ${isBlank('CONCAT(r.address_line_1, r.address_line_2, r.city, r.state, r.pincode)')}`,
    ),
  },
};
