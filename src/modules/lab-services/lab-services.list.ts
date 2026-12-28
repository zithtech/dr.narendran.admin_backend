import {
  CHANGED_AT,
  countDistinct,
  countWhere,
  type PagedListSpec,
  STATUS_FACET,
  TENURE_SORT,
  textSort,
} from '@/shared/index.js';

const CATEGORY = "COALESCE(NULLIF(TRIM(r.category), ''), NULLIF(TRIM(r.service_category), ''))";
const PRICE = 'COALESCE(r.price, 0)';

/** The Lab Services table. */
export const labServiceListSpec: PagedListSpec = {
  base: 'SELECT * FROM lab_services',
  search: ['r.name', 'r.service_code', CATEGORY, 'r.sample_type'],
  facets: {
    status: STATUS_FACET,
    category: `COALESCE(${CATEGORY}, 'Uncategorized')`,
    sample: "COALESCE(NULLIF(TRIM(r.sample_type), ''), 'Not specified')",
  },
  sorts: {
    name: textSort('r.name'),
    service_category: textSort(CATEGORY),
    sample_type: textSort('r.sample_type'),
    service_price: PRICE,
    status: STATUS_FACET,
    tenure: TENURE_SORT,
    activity: CHANGED_AT,
  },
  orderBy: 'r.name ASC',
  stats: {
    categories: countDistinct(CATEGORY),
    sampleTypes: countDistinct('r.sample_type'),
    averagePrice: `AVG(r.price) FILTER (WHERE ${PRICE} > 0)`,
    highestPrice: 'MAX(r.price)',
    missing: countWhere(`${PRICE} <= 0 OR ${CATEGORY} IS NULL`),
  },
};
