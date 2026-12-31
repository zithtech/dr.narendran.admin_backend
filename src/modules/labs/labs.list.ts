import {
  CHANGED_AT,
  CITY_FACET,
  countWhere,
  isBlank,
  type PagedListSpec,
  STATUS_FACET,
  textSort,
} from '@/shared/index.js';

/**
 * Labs with the services they offer and their client portal account. The services come in
 * a fixed order, so a lab reads the same in every answer (its row sent after an edit too).
 */
export const LAB_SELECT = `
  SELECT l.*,
         COALESCE(json_agg(s.* ORDER BY s.name, s.id) FILTER (WHERE s.id IS NOT NULL), '[]') AS services,
         CASE WHEN lpu.id IS NOT NULL THEN
           json_build_object(
             'id', lpu.id,
             'username', lpu.username,
             'email', lpu.email,
             'status', lpu.status,
             'must_change_password', lpu.must_change_password,
             'last_login_at', lpu.last_login_at,
             'created_at', lpu.created_at
           )
         END AS portal_account
    FROM labs l
    LEFT JOIN lab_service_mappings lsm ON l.id = lsm.lab_id
    LEFT JOIN lab_services s ON lsm.service_id = s.id
    LEFT JOIN lab_portal_users lpu ON lpu.lab_id = l.id
   GROUP BY l.id, lpu.id`;

const SERVICE_COUNT = 'json_array_length(r.services)';

/** The Linked Labs table. */
export const labListSpec: PagedListSpec = {
  base: LAB_SELECT,
  search: ['r.name', 'r.phone', 'r.address_line_1', 'r.city', 'r.state', 'r.pincode'],
  facets: {
    status: STATUS_FACET,
    portal: "CASE WHEN r.portal_account IS NULL THEN 'none' ELSE 'active' END",
    city: CITY_FACET,
  },
  sorts: {
    name: textSort('r.name'),
    contact: textSort("COALESCE(NULLIF(r.phone, ''), r.email)"),
    address: textSort('r.city'),
    services: SERVICE_COUNT,
    status: STATUS_FACET,
    portal: '(r.portal_account IS NULL)::int',
    activity: CHANGED_AT,
  },
  orderBy: 'r.created_at DESC',
  stats: {
    withPortal: countWhere('r.portal_account IS NOT NULL'),
    withoutServices: countWhere(`${SERVICE_COUNT} = 0`),
    services: `(SELECT COUNT(DISTINCT NULLIF(LOWER(TRIM(s ->> 'name')), ''))
                  FROM base o, json_array_elements(o.services) s)`,
    missing: countWhere(
      `${isBlank('r.phone')} OR ${isBlank('CONCAT(r.address_line_1, r.address_line_2, r.city, r.state, r.pincode)')}`,
    ),
  },
};
