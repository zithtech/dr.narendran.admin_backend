import type { Request, Response } from 'express';
import { z } from 'zod';

import { pool } from '@/db/pool.js';
import { ValidationError } from '@/http/errors.js';

import { handleControllerError, sendSuccess } from '../controllers/response.helper.js';
import { databaseTimeZone, timeZoneSchema } from './timeZone.js';

/**
 * Filtering, search, sorting and paging of the admin tables, done by the database.
 *
 * A list describes itself with a `PagedListSpec`; `GET <list>?paged=true&...` then returns
 * one page plus the totals, filter counts and summary figures over every row the caller may
 * see. Without `paged` each endpoint keeps its earlier response, which dropdowns rely on.
 *
 * Every SQL text below comes from a spec in the code. Request values only ever travel as
 * query parameters, and filter and sort names are looked up in the spec.
 */

export interface PagedListSpec {
  /**
   * SELECT returning every row the caller may see, with its own parameters as $1, $2...
   * The expressions below read it as `r`. Columns starting with "_" are not sent.
   * `{{tz}}` in any text stands for the viewer's time zone.
   */
  base: string;
  params?: unknown[];
  /** Text expressions the search looks in. */
  search: readonly string[];
  /** Filter name -> text expression. NULL means the row has no value for this filter. */
  facets?: Readonly<Record<string, string>>;
  /** Timestamp behind the date range and the `added` month filter; null for lists without. */
  date?: string | null;
  /** Filter on the month of `date`. Default: `added`; null for none. */
  monthFacet?: string | null;
  /** Table column -> ORDER BY expression. */
  sorts?: Readonly<Record<string, string>>;
  /** Order without a chosen column, e.g. 'r.created_at DESC'. Also breaks ties. */
  orderBy: string;
  /** Expression that is different for each row: the last tie-break. */
  key?: string;
  /** Summary figure -> aggregate expression over all rows. */
  stats?: Readonly<Record<string, string>>;
  /** The same for texts, e.g. the name behind a highest value. */
  texts?: Readonly<Record<string, string>>;
  /** Tab -> condition. Unlike the values of a filter, tabs may overlap. */
  tabs?: Readonly<Record<string, string>>;
}

export interface PagedListQuery {
  page: number;
  limit: number;
  /** Only this row, for links that open one record. */
  id?: string | undefined;
  search?: string | undefined;
  /** Filter name -> accepted values; a row must match one value of every filter. */
  filters: Record<string, string[]>;
  tab?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  sortBy?: string | undefined;
  sortOrder: 'asc' | 'desc';
  tz: string;
}

export interface PagedListMeta {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  /** All rows, before any filter. */
  overall: number;
  /** Rows per filter option, before any filter; `tab` holds those of each tab. */
  facets: Record<string, Record<string, number>>;
  stats: Record<string, number>;
  texts?: Record<string, string | null>;
}

const blankToUndefined = (v: unknown) =>
  typeof v === 'string' && v.trim() === '' ? undefined : v;

function parseJson(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return v; // refused by the record schema
  }
}

const LOAD_FAILED = 'Failed to load the list';
const FILTERS_MESSAGE = 'filters must be a JSON object of value lists';
const dateTime = (name: string) =>
  z.preprocess(
    blankToUndefined,
    z.iso.datetime({ offset: true, message: `${name} must be an ISO 8601 date-time` }).optional(),
  );

export const pagedListQuerySchema = z.object({
  page: z.preprocess(
    blankToUndefined,
    z.coerce
      .number({ message: 'page must be a whole number of 1 or more' })
      .int('page must be a whole number of 1 or more')
      .min(1, 'page must be a whole number of 1 or more')
      .max(1_000_000, 'page is too large')
      .default(1),
  ),
  limit: z.preprocess(
    blankToUndefined,
    z.coerce
      .number({ message: 'limit must be a whole number from 1 to 100' })
      .int('limit must be a whole number from 1 to 100')
      .min(1, 'limit must be a whole number from 1 to 100')
      .max(100, 'limit must be a whole number from 1 to 100')
      .default(25),
  ),
  id: z.preprocess(blankToUndefined, z.string().max(100).optional()),
  search: z.preprocess(
    blankToUndefined,
    z.string().trim().max(200, 'search cannot exceed 200 characters').optional(),
  ),
  filters: z.preprocess(
    (v) => parseJson(blankToUndefined(v)),
    z
      .record(z.string(), z.array(z.string().max(300)).max(200), { message: FILTERS_MESSAGE })
      .default({}),
  ),
  tab: z.preprocess(blankToUndefined, z.string().max(64).optional()),
  from: dateTime('from'),
  to: dateTime('to'),
  sortBy: z.preprocess(blankToUndefined, z.string().max(64).optional()),
  sortOrder: z.preprocess(
    blankToUndefined,
    z.enum(['asc', 'desc'], { message: 'sortOrder must be asc or desc' }).default('asc'),
  ),
  /** IANA zone the months are counted in (the viewer's own). */
  tz: timeZoneSchema,
});

/** Today's date where the viewer is. */
export const VIEWER_TODAY = '(NOW() AT TIME ZONE {{tz}}::text)::date';

/* ── Expressions lists share ─────────────────────────────── */

/**
 * Sorts text without regard to case; rows without a value come first. Numbers inside the
 * text are padded to 20 digits, so "Room 2" comes before "Room 10".
 */
export const textSort = (expr: string) =>
  `regexp_replace(regexp_replace(LOWER(COALESCE((${expr})::text, '')),` +
  ` '([0-9]+)', '${'0'.repeat(20)}\\1', 'g'), '[0-9]*([0-9]{20})(?![0-9])', '\\1', 'g')`;
/** The latest change: `updated_at`, else `created_at`. */
export const CHANGED_AT = 'COALESCE(r.updated_at, r.created_at)';
/** Newest first when ascending, for "Member for". */
export const TENURE_SORT = '-EXTRACT(EPOCH FROM r.created_at)';
export const STATUS_FACET = 'r.status::text';
export const CITY_FACET = "NULLIF(TRIM(r.city), '')";
/** "o+" and "O+" are one option. */
export const BLOOD_FACET = "NULLIF(UPPER(TRIM(r.blood_group)), '')";
/** The first value that is not empty. */
export const firstFilled = (...exprs: string[]) =>
  `COALESCE(${exprs.map((expr) => `NULLIF(TRIM((${expr})::text), '')`).join(', ')})`;
/** MALE / Male / male are one option; blank counts as not specified. */
export const GENDER_FACET = "COALESCE(NULLIF(UPPER(TRIM(r.gender)), ''), 'UNSPECIFIED')";

export const isBlank = (expr: string) => `COALESCE(TRIM((${expr})::text), '') = ''`;
export const countWhere = (condition: string) => `COUNT(*) FILTER (WHERE ${condition})`;
/** Different non-blank values, ignoring case and outer spaces. */
export const countDistinct = (expr: string) =>
  `COUNT(DISTINCT NULLIF(LOWER(TRIM((${expr})::text)), ''))`;

/* ── Building the queries ────────────────────────────────── */

interface Sql {
  text: string;
  values: unknown[];
}

const has = (record: Readonly<Record<string, string>> | undefined, name: string) =>
  record !== undefined && Object.prototype.hasOwnProperty.call(record, name);

function literal(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/** The rows query and the summary query of a list. Exported for the tests. */
export function buildPagedList(
  spec: PagedListSpec,
  query: PagedListQuery,
): { rows: Sql; summary: Sql } {
  const date = spec.date === undefined ? 'r.created_at' : spec.date;
  const monthFacet = spec.monthFacet === undefined ? 'added' : spec.monthFacet;

  const compose = (build: (param: (value: unknown) => string) => string): Sql => {
    const values = [...(spec.params ?? [])];
    const param = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };
    let text = build(param);
    // Only sent when used: Postgres refuses parameters a statement does not mention.
    if (text.includes('{{tz}}')) text = text.replaceAll('{{tz}}', param(query.tz));
    return { text, values };
  };

  const facets: Record<string, string> = { ...spec.facets };
  if (date && monthFacet) {
    facets[monthFacet] = `to_char((${date})::timestamptz AT TIME ZONE {{tz}}::text, 'YYYY-MM')`;
  }

  const whereOf = (param: (value: unknown) => string): string => {
    const conditions: string[] = [];
    if (query.id) conditions.push(`(${spec.key ?? 'r.id'})::text = ${param(query.id)}`);
    for (const [name, accepted] of Object.entries(query.filters)) {
      if (!has(facets, name)) throw new ValidationError(`Unknown filter: ${name}`);
      if (accepted.length > 0) {
        conditions.push(`(${facets[name]}) = ANY(${param(accepted)}::text[])`);
      }
    }
    if (query.tab) {
      if (!has(spec.tabs, query.tab)) throw new ValidationError(`Unknown tab: ${query.tab}`);
      conditions.push(`(${spec.tabs?.[query.tab]})`);
    }
    if (query.search) {
      // LIKE wildcards are escaped, so "50%" and "a_b" match literally.
      const pattern = param(`%${query.search.replace(/[\\%_]/g, '\\$&')}%`);
      const matches = spec.search.map((expr) => `(${expr})::text ILIKE ${pattern}`);
      conditions.push(matches.length > 0 ? `(${matches.join(' OR ')})` : 'FALSE');
    }
    if (date) {
      // Milliseconds, like the ISO times sent, so a bound includes the row it came from.
      const at = `date_trunc('milliseconds', (${date})::timestamptz)`;
      if (query.from) conditions.push(`${at} >= ${param(query.from)}::timestamptz`);
      if (query.to) conditions.push(`${at} <= ${param(query.to)}::timestamptz`);
    }
    return conditions.length > 0 ? conditions.join(' AND ') : 'TRUE';
  };

  const order: string[] = [];
  if (query.sortBy) {
    if (!has(spec.sorts, query.sortBy)) throw new ValidationError(`Unknown sort: ${query.sortBy}`);
    const expr = spec.sorts?.[query.sortBy] ?? '';
    order.push(query.sortOrder === 'desc' ? `${expr} DESC NULLS LAST` : `${expr} ASC NULLS FIRST`);
  }
  order.push(spec.orderBy, spec.key ?? 'r.id');

  const rows = compose((param) => {
    const where = whereOf(param);
    const limit = param(query.limit);
    const offset = param((query.page - 1) * query.limit);
    return (
      `WITH base AS (${spec.base}) SELECT r.* FROM base r WHERE ${where}` +
      ` ORDER BY ${order.join(', ')} LIMIT ${limit}::int OFFSET ${offset}::int`
    );
  });

  const summary = compose((param) => {
    const where = whereOf(param);
    const facetCounts = Object.entries(facets).map(
      ([name, expr]) =>
        `${literal(name)}, (SELECT COALESCE(jsonb_object_agg(f.v, f.n), '{}'::jsonb) FROM` +
        ` (SELECT (${expr})::text AS v, COUNT(*)::int AS n FROM base r GROUP BY 1) f` +
        " WHERE f.v IS NOT NULL AND f.v <> '')",
    );
    if (spec.tabs) {
      const tabs = Object.entries(spec.tabs).map(
        ([name, condition]) => `${literal(name)}, COUNT(*) FILTER (WHERE ${condition})`,
      );
      facetCounts.push(`'tab', jsonb_build_object(${tabs.join(', ')})`);
    }
    const stats = Object.entries(spec.stats ?? {}).map(
      ([name, expr]) => `${literal(name)}, COALESCE((${expr})::float8, 0)`,
    );
    const texts = Object.entries(spec.texts ?? {}).map(
      ([name, expr]) => `${literal(name)}, (${expr})::text`,
    );
    return (
      `WITH base AS MATERIALIZED (${spec.base})` +
      ` SELECT COUNT(*)::int AS overall, COUNT(*) FILTER (WHERE ${where})::int AS total,` +
      ` jsonb_build_object(${stats.join(', ')}) AS stats,` +
      ` jsonb_build_object(${texts.join(', ')}) AS texts,` +
      ` jsonb_build_object(${facetCounts.join(', ')}) AS facets FROM base r`
    );
  });

  return { rows, summary };
}

/** Rows as sent: columns starting with "_" are left out. */
const sentRow = <Row>(row: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(row).filter(([name]) => !name.startsWith('_'))) as Row;

/** The one row of a `summary` query. */
interface SummaryRow {
  total?: number | string | null;
  overall?: number | string | null;
  facets?: PagedListMeta['facets'] | null;
  stats?: PagedListMeta['stats'] | null;
  texts?: Record<string, string | null> | null;
}

function metaOf(spec: PagedListSpec, query: PagedListQuery, summary: SummaryRow): PagedListMeta {
  const total = Number(summary.total ?? 0);
  return {
    total,
    page: query.page,
    limit: query.limit,
    totalPages: Math.max(1, Math.ceil(total / query.limit)),
    overall: Number(summary.overall ?? 0),
    facets: summary.facets ?? {},
    stats: summary.stats ?? {},
    ...(spec.texts ? { texts: summary.texts ?? {} } : {}),
  };
}

export async function runPagedList<Row extends Record<string, any> = Record<string, any>>(
  spec: PagedListSpec,
  query: PagedListQuery,
): Promise<{ rows: Row[]; meta: PagedListMeta }> {
  const sql = buildPagedList(spec, { ...query, tz: await databaseTimeZone(query.tz) });
  const [rowsResult, summaryResult] = await Promise.all([
    pool.query(sql.rows.text, sql.rows.values),
    pool.query(sql.summary.text, sql.summary.values),
  ]);
  return {
    rows: rowsResult.rows.map((row: Record<string, unknown>) => sentRow<Row>(row)),
    meta: metaOf(spec, query, summaryResult.rows[0] ?? {}),
  };
}

/**
 * After a change to one row, what a list on screen needs instead of loading its page again:
 * that row as the list shows it, or null when it no longer matches the view (its filters,
 * search or tab), and the totals, filter counts and figures of that view.
 */
export async function runPagedRowChange<Row extends Record<string, any> = Record<string, any>>(
  spec: PagedListSpec,
  query: PagedListQuery,
  id: string,
): Promise<{ row: Row | null; meta: PagedListMeta }> {
  const tz = await databaseTimeZone(query.tz);
  const view = buildPagedList(spec, { ...query, tz, id: undefined });
  const one = buildPagedList(spec, { ...query, tz, id, page: 1, limit: 1 });
  const [rowResult, summaryResult] = await Promise.all([
    pool.query(one.rows.text, one.rows.values),
    pool.query(view.summary.text, view.summary.values),
  ]);
  const row = rowResult.rows[0] as Record<string, unknown> | undefined;
  return {
    row: row ? sentRow<Row>(row) : null,
    meta: metaOf(spec, query, summaryResult.rows[0] ?? {}),
  };
}

/**
 * After an edit from a table, what it needs instead of loading its page again (see
 * runPagedRowChange), for the view the table sent (`paged=true`). Null when no view was
 * sent or on failure: the table then loads its page itself.
 */
export async function pagedRowAfterEdit(
  req: Request,
  spec: PagedListSpec,
  id: string,
): Promise<{ row: Record<string, unknown> | null; meta: PagedListMeta } | null> {
  if (!wantsPagedList(req)) return null;
  try {
    return await runPagedRowChange(spec, pagedListQuerySchema.parse(req.query), id);
  } catch {
    return null;
  }
}

/**
 * After a delete from a table, the page that table shows now, in the answer of the delete
 * instead of a second request: its rows (one from the next page fills the gap) and figures.
 * Null when no view was sent (`paged=true`), when the page is past the end now (the table
 * then moves back itself) or on failure: the table then loads its page itself.
 */
export async function pagedListAfterDelete(
  req: Request,
  spec: PagedListSpec,
): Promise<{ data: Record<string, unknown>[]; meta: PagedListMeta } | null> {
  if (!wantsPagedList(req)) return null;
  try {
    const query = pagedListQuerySchema.parse(req.query);
    const { rows, meta } = await runPagedList(spec, query);
    if (rows.length === 0 && query.page > 1) return null;
    return { data: rows, meta };
  } catch {
    return null;
  }
}

/* ── Lists worked out in code ────────────────────────────── */

/**
 * The same for rows that are not plain table rows, e.g. people with the shift that applies
 * to them. `rows` come in their default order.
 */
export interface PagedArraySpec<T> {
  search: (row: T) => (string | null | undefined)[];
  facets?: Readonly<Record<string, (row: T) => string | null | undefined>>;
  date?: (row: T) => string | Date | null | undefined;
  monthFacet?: string;
  sorts?: Readonly<Record<string, (row: T) => string | number>>;
  stats?: (rows: T[], tz: string) => Record<string, number>;
  tabs?: Readonly<Record<string, (row: T) => boolean>>;
}

/** "2026-09" of a moment in a time zone. */
export function monthIn(value: string | Date | null | undefined, tz: string): string | null {
  const at = value ? new Date(value) : null;
  if (!at || Number.isNaN(at.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}`;
}

export function pageOfArray<T>(
  all: T[],
  spec: PagedArraySpec<T>,
  query: PagedListQuery,
): { rows: T[]; meta: PagedListMeta } {
  const { date } = spec;
  const facets: Record<string, (row: T) => string | null | undefined> = { ...spec.facets };
  if (date) facets[spec.monthFacet ?? 'added'] = (row) => monthIn(date(row), query.tz);

  const chosen = Object.entries(query.filters).map(([name, accepted]) => {
    const valueOf = Object.prototype.hasOwnProperty.call(facets, name) ? facets[name] : undefined;
    if (!valueOf) throw new ValidationError(`Unknown filter: ${name}`);
    return { valueOf, accepted };
  });
  const tabs = spec.tabs ?? {};
  const inTab =
    query.tab && Object.prototype.hasOwnProperty.call(tabs, query.tab) ? tabs[query.tab] : null;
  if (query.tab && !inTab) throw new ValidationError(`Unknown tab: ${query.tab}`);
  const needle = query.search?.toLowerCase();
  const from = query.from ? Date.parse(query.from) : null;
  const to = query.to ? Date.parse(query.to) : null;

  const matching = all.filter((row) => {
    if (inTab && !inTab(row)) return false;
    for (const { valueOf, accepted } of chosen) {
      if (accepted.length > 0 && !accepted.includes(valueOf(row) ?? '')) return false;
    }
    if (needle && !spec.search(row).some((text) => text?.toLowerCase().includes(needle))) {
      return false;
    }
    if (date && (from !== null || to !== null)) {
      const value = date(row);
      const at = value ? new Date(value).getTime() : NaN;
      if (Number.isNaN(at)) return false;
      if (from !== null && at < from) return false;
      if (to !== null && at > to) return false;
    }
    return true;
  });

  if (query.sortBy) {
    const sorts = spec.sorts ?? {};
    const keyOf = Object.prototype.hasOwnProperty.call(sorts, query.sortBy)
      ? sorts[query.sortBy]
      : undefined;
    if (!keyOf) throw new ValidationError(`Unknown sort: ${query.sortBy}`);
    const direction = query.sortOrder === 'desc' ? -1 : 1;
    matching.sort((a, b) => {
      const x = keyOf(a);
      const y = keyOf(b);
      const order =
        typeof x === 'number' && typeof y === 'number'
          ? x - y
          : String(x).localeCompare(String(y), undefined, { numeric: true });
      return order * direction;
    });
  }

  const counts: Record<string, Record<string, number>> = {};
  for (const [name, valueOf] of Object.entries(facets)) {
    const byValue: Record<string, number> = {};
    for (const row of all) {
      const value = valueOf(row);
      if (value) byValue[value] = (byValue[value] ?? 0) + 1;
    }
    counts[name] = byValue;
  }

  if (spec.tabs) {
    counts['tab'] = Object.fromEntries(
      Object.entries(spec.tabs).map(([name, belongs]) => [name, all.filter(belongs).length]),
    );
  }

  const start = (query.page - 1) * query.limit;
  return {
    rows: matching.slice(start, start + query.limit),
    meta: {
      total: matching.length,
      page: query.page,
      limit: query.limit,
      totalPages: Math.max(1, Math.ceil(matching.length / query.limit)),
      overall: all.length,
      facets: counts,
      stats: spec.stats?.(all, query.tz) ?? {},
    },
  };
}

/** `sendPagedList` for rows worked out in code. */
export async function sendPagedArray<T>(
  req: Request,
  res: Response,
  load: () => Promise<T[]>,
  spec: PagedArraySpec<T>,
): Promise<void> {
  try {
    const query = pagedListQuerySchema.parse(req.query);
    const { rows: data, meta } = pageOfArray(await load(), spec, query);
    sendSuccess(res, { data, meta });
  } catch (err: unknown) {
    handleControllerError(res, err, LOAD_FAILED);
  }
}

/**
 * pagedRowAfterEdit for rows worked out in code: `all` as they are after the edit. The row
 * is null when it no longer matches the view's search and filters (it left the view).
 */
export function arrayRowAfterEdit<T>(
  req: Request,
  all: T[],
  spec: PagedArraySpec<T>,
  idOf: (row: T) => string,
  id: string,
): { row: T | null; meta: PagedListMeta } | null {
  if (!wantsPagedList(req)) return null;
  try {
    const query = pagedListQuerySchema.parse(req.query);
    const changed = all.filter((row) => idOf(row) === id);
    const [row = null] = pageOfArray(changed, spec, { ...query, page: 1, limit: 1 }).rows;
    return { row, meta: pageOfArray(all, spec, query).meta };
  } catch {
    return null;
  }
}

/** pagedListAfterDelete for rows worked out in code: `all` as they are after the delete. */
export function arrayPageAfterDelete<T>(
  req: Request,
  all: T[],
  spec: PagedArraySpec<T>,
): { data: T[]; meta: PagedListMeta } | null {
  if (!wantsPagedList(req)) return null;
  try {
    const query = pagedListQuerySchema.parse(req.query);
    const { rows, meta } = pageOfArray(all, spec, query);
    if (rows.length === 0 && query.page > 1) return null;
    return { data: rows, meta };
  } catch {
    return null;
  }
}

/** Whether the request asks for one page in the form described above. */
export const wantsPagedList = (req: Request): boolean => req.query['paged'] === 'true';

/**
 * Answers a `paged=true` request. `finish` completes the rows of the page, e.g. with signed
 * file links or nested records.
 */
export async function sendPagedList(
  req: Request,
  res: Response,
  spec: PagedListSpec,
  finish?: (rows: any[]) => unknown[] | Promise<unknown[]>,
): Promise<void> {
  try {
    const query = pagedListQuerySchema.parse(req.query);
    const { rows, meta } = await runPagedList(spec, query);
    sendSuccess(res, { data: finish ? await finish(rows) : rows, meta });
  } catch (err: unknown) {
    handleControllerError(res, err, LOAD_FAILED);
  }
}
