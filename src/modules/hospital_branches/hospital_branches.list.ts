import {
  CHANGED_AT,
  CITY_FACET,
  countDistinct,
  countWhere,
  isBlank,
  type PagedListSpec,
  STATUS_FACET,
  TENURE_SORT,
  textSort,
} from '@/shared/index.js';

/** The Branches table. */
export const branchListSpec: PagedListSpec = {
  base: `
    SELECT b.*, h.name AS hospital_name
      FROM hospital_branches b
      LEFT JOIN hospitals h ON b.hospital_id = h.id`,
  search: [
    'r.name',
    'r.branch_code',
    'r.hospital_name',
    'r.phone',
    'r.address',
    'r.address_line_1',
    'r.city',
    'r.state',
    'r.pincode',
  ],
  facets: {
    hospital: "COALESCE(r.hospital_name, 'Unknown hospital')",
    status: STATUS_FACET,
    city: CITY_FACET,
  },
  sorts: {
    name: textSort('r.name'),
    hospital: textSort('r.hospital_name'),
    phone: textSort('r.phone'),
    address: textSort('r.city'),
    tenure: TENURE_SORT,
    status: STATUS_FACET,
    activity: CHANGED_AT,
  },
  orderBy: 'r.created_at DESC',
  stats: {
    hospitals: countDistinct('r.hospital_id'),
    cities: countDistinct('r.city'),
    states: countDistinct('r.state'),
    missing: countWhere(
      `${isBlank('r.phone')} OR (${isBlank("CONCAT(r.address_line_1, r.address_line_2, r.city, r.state, r.pincode)")} AND ${isBlank('r.address')})`,
    ),
  },
};
