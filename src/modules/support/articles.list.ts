import { countWhere, type PagedListSpec, textSort } from '@/shared/index.js';

const HELPFUL = 'COALESCE(r.helpful_count, 0)';
const NOT_HELPFUL = 'COALESCE(r.unhelpful_count, 0)';
const TYPE = "CASE WHEN r.is_faq THEN 'FAQ' ELSE 'GUIDE' END";

/** The knowledge base table of the support pages. */
export const articleListSpec: PagedListSpec = {
  base: 'SELECT * FROM support_knowledge_articles',
  search: ['r.title', 'r.slug', 'r.content', 'r.keywords'],
  facets: {
    category: 'r.category::text',
    type: TYPE,
    feedback: `CASE WHEN ${HELPFUL} = 0 AND ${NOT_HELPFUL} = 0 THEN 'NONE'
      WHEN ${NOT_HELPFUL} > ${HELPFUL} THEN 'NOT_HELPFUL' ELSE 'HELPFUL' END`,
  },
  date: 'COALESCE(r.updated_at, r.created_at)',
  monthFacet: null,
  sorts: {
    title: textSort('r.title'),
    type: TYPE,
    category: 'r.category::text',
    status: 'r.status::text',
    feedback: HELPFUL,
    updated_at: 'COALESCE(r.updated_at, r.created_at)',
  },
  orderBy: 'r.created_at DESC',
  stats: {
    helpful: `SUM(${HELPFUL})`,
    notHelpful: `SUM(${NOT_HELPFUL})`,
  },
  tabs: {
    FAQ: 'r.is_faq',
    PUBLISHED: "r.status = 'PUBLISHED'",
    DRAFT: "r.status = 'DRAFT'",
    ARCHIVED: "r.status = 'ARCHIVED'",
  },
};
