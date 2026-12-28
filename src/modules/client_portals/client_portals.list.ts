import {
  countDistinct,
  countWhere,
  type PagedListSpec,
  STATUS_FACET,
  textSort,
} from '@/shared/index.js';

/** Lab portal accounts, and the older accounts that are not linked to a lab. */
const PORTAL_ACCOUNTS = `
  SELECT u.id, u.lab_id, l.name AS lab_name, u.username, u.email, 'Lab Admin' AS role, u.status,
         u.must_change_password, u.last_login_at::timestamptz AS last_login_at,
         u.created_at::timestamptz AS created_at, false AS legacy
    FROM lab_portal_users u
    JOIN labs l ON u.lab_id = l.id
  UNION ALL
  SELECT cp.id, NULL::uuid, NULL::text, cp.username, cp.username, cp.role, cp.status,
         false, NULL::timestamptz, cp.created_at, true
    FROM client_portals cp
   WHERE NOT EXISTS (SELECT 1 FROM lab_portal_users u WHERE u.id = cp.id)`;

const ROLE = "COALESCE(NULLIF(r.role, ''), 'Lab Admin')";

/** The Client Portals table. */
export const clientPortalListSpec: PagedListSpec = {
  base: PORTAL_ACCOUNTS,
  search: ['r.lab_name', 'r.email', 'r.username', 'r.role'],
  facets: {
    status: STATUS_FACET,
    login:
      "CASE WHEN r.last_login_at IS NOT NULL THEN 'used' WHEN r.legacy THEN 'unknown' ELSE 'never' END",
    role: ROLE,
  },
  sorts: {
    email: textSort("COALESCE(NULLIF(TRIM(r.lab_name), ''), r.email)"),
    role: textSort(`COALESCE(NULLIF(TRIM(r.username), ''), ${ROLE})`),
    status: STATUS_FACET,
    login: 'r.last_login_at',
    created: 'r.created_at',
  },
  orderBy: 'r.legacy, r.created_at DESC',
  stats: {
    labs: countDistinct('r.lab_id'),
    withoutLab: countWhere('r.lab_id IS NULL'),
  },
};
