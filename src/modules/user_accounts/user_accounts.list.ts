import {
  CHANGED_AT,
  countDistinct,
  countWhere,
  type PagedListSpec,
  STATUS_FACET,
  textSort,
} from '@/shared/index.js';

/** The User Accounts table. */
export const userAccountListSpec: PagedListSpec = {
  base: 'SELECT id, username, role, status, created_at, updated_at FROM user_accounts',
  search: ['r.username', 'r.role'],
  facets: { role: 'r.role::text', status: STATUS_FACET },
  sorts: {
    username: textSort('r.username'),
    role: textSort('r.role'),
    status: STATUS_FACET,
    created: 'r.created_at',
    activity: CHANGED_AT,
  },
  orderBy: 'r.created_at DESC',
  stats: {
    roles: countDistinct('r.role'),
    doctors: countWhere("UPPER(TRIM(r.role)) = 'DOCTOR'"),
    patients: countWhere("UPPER(TRIM(r.role)) = 'PATIENT'"),
  },
};
