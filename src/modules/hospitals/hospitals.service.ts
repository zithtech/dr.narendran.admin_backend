import { generateReferenceCode, withClient } from '@/shared/index.js';

import type { HospitalListQuery } from './hospitals.schema.js';

export interface CreateHospitalInput {
  name: string;
  address?: string | null;
  address_line_1?: string | null;
  address_line_2?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  phone?: string | null;
  email?: string | null;
  /** Undefined on an update keeps the stored link. */
  map_link?: string | null | undefined;
  status: 'ACTIVE' | 'INACTIVE';
}

export interface UpdateHospitalInput extends CreateHospitalInput {
  id: string;
}

let hospitalColumnsEnsured = false;
async function ensureHospitalColumns(client: any): Promise<void> {
  if (hospitalColumnsEnsured) return;
  try {
    await client.query(`
      ALTER TABLE hospitals 
        ADD COLUMN IF NOT EXISTS address_line_1 VARCHAR(255),
        ADD COLUMN IF NOT EXISTS address_line_2 VARCHAR(255),
        ADD COLUMN IF NOT EXISTS city VARCHAR(100),
        ADD COLUMN IF NOT EXISTS state VARCHAR(100),
        ADD COLUMN IF NOT EXISTS pincode VARCHAR(20);
    `);
    hospitalColumnsEnsured = true;
  } catch (err) {
    console.error('Failed to ensure hospital address columns:', err);
  }
}

/** SQL for "has an email" and "has a phone": a blank value counts as none. */
const HAS_EMAIL = "COALESCE(h.email, '') <> ''";
const HAS_PHONE = "COALESCE(h.phone, '') <> ''";
/** complete: both; partial: one; missing: neither (same rule as the Hospitals page). */
const CONTACT_LEVEL =
  'CASE WHEN ' + HAS_EMAIL + ' AND ' + HAS_PHONE + " THEN 'complete'" +
  ' WHEN ' + HAS_EMAIL + ' OR ' + HAS_PHONE + " THEN 'partial' ELSE 'missing' END";

/**
 * WHERE clause of the hospital list. $1 status, $2 ILIKE pattern, $3 contact
 * level, $4 created from, $5 created to; each NULL when not filtered.
 */
const HOSPITAL_LIST_FILTER =
  '($1::text IS NULL OR h.status::text = $1)' +
  ' AND ($2::text IS NULL' +
  ' OR h.name ILIKE $2 OR h.hospital_code ILIKE $2' +
  ' OR h.email ILIKE $2 OR h.phone ILIKE $2' +
  ' OR h.address ILIKE $2 OR h.address_line_1 ILIKE $2 OR h.address_line_2 ILIKE $2' +
  ' OR h.city ILIKE $2 OR h.state ILIKE $2 OR h.pincode ILIKE $2)' +
  ' AND ($3::text IS NULL OR ' + CONTACT_LEVEL + ' = $3)' +
  // Millisecond precision, like the ISO times the client sends, so an inclusive
  // bound includes the row it was taken from.
  " AND ($4::timestamptz IS NULL OR date_trunc('milliseconds', h.created_at) >= $4)" +
  " AND ($5::timestamptz IS NULL OR date_trunc('milliseconds', h.created_at) <= $5)";

/** ORDER BY expression per sortBy value: a fixed allowlist, never request text. */
const HOSPITAL_SORT_SQL = {
  name: 'LOWER(h.name)',
  hospital_code: 'h.hospital_code',
  status: 'h.status::text',
  created_at: 'h.created_at',
  updated_at: 'COALESCE(h.updated_at, h.created_at)',
} as const;

type HospitalListOptions = Pick<HospitalListQuery, 'page' | 'limit'> & Partial<HospitalListQuery>;

export interface HospitalFacetCounts {
  status: Record<string, number>;
  contact: Record<string, number>;
  /** By month added ("2026-09"), in the requested time zone. */
  added: Record<string, number>;
}

export class HospitalsService {
  async getAllHospitals() {
    return withClient(async client => {
      await ensureHospitalColumns(client);
      const { rows: hospitals } = await client.query(
        'SELECT * FROM hospitals ORDER BY created_at DESC',
      );
      const { rows: branches } = await client.query(
        'SELECT * FROM hospital_branches ORDER BY name ASC',
      );

      const branchMap = new Map<string, any[]>();
      for (const b of branches) {
        if (!branchMap.has(b.hospital_id)) {
          branchMap.set(b.hospital_id, []);
        }
        branchMap.get(b.hospital_id)!.push(b);
      }

      return hospitals.map(h => ({
        ...h,
        branches: branchMap.get(h.id) || [],
      }));
    });
  }

  /**
   * One page of hospitals with their branches. `search` matches name, code,
   * email, phone and address (case-insensitive); status, contact and the
   * created_at range filter exactly. `total` counts every hospital matching the
   * filters; `facets` counts all hospitals (unfiltered) per filter option, and
   * `overall` is the number of hospitals.
   */
  async listHospitals(query: HospitalListOptions) {
    return withClient(async client => {
      await ensureHospitalColumns(client);
      // Escape LIKE wildcards so a search for "50%" or "a_b" matches literally.
      const pattern = query.search ? `%${query.search.replace(/[\\%_]/g, '\\$&')}%` : null;
      const filters = [
        query.status ?? null,
        pattern,
        query.contact ?? null,
        query.from ?? null,
        query.to ?? null,
      ];
      const sortSql = HOSPITAL_SORT_SQL[query.sortBy ?? 'created_at'];
      const direction = query.sortOrder === 'asc' ? 'ASC' : 'DESC';

      const { rows: countRows } = await client.query(
        'SELECT COUNT(*)::int AS total FROM hospitals h WHERE ' + HOSPITAL_LIST_FILTER,
        filters,
      );
      const total = Number(countRows[0]?.total ?? 0);

      const { rows } = await client.query(
        'SELECT h.* FROM hospitals h WHERE ' +
          HOSPITAL_LIST_FILTER +
          ' ORDER BY ' + sortSql + ' ' + direction +
          // created_at and id break ties, so no row repeats or vanishes across pages.
          ', h.created_at DESC, h.id DESC LIMIT $6 OFFSET $7',
        [...filters, query.limit, (query.page - 1) * query.limit],
      );

      // Facet counts over every hospital, like the page's own filter options.
      // An unknown zone name falls back to UTC instead of failing the query.
      const { rows: facetRows } = await client.query(
        'SELECT h.status::text AS status, ' + CONTACT_LEVEL + ' AS contact,' +
          " to_char(h.created_at AT TIME ZONE COALESCE((SELECT name FROM pg_timezone_names WHERE name = $1), 'UTC'), 'YYYY-MM') AS month," +
          ' COUNT(*)::int AS n FROM hospitals h GROUP BY 1, 2, 3',
        [query.tz ?? 'UTC'],
      );
      const facets: HospitalFacetCounts = { status: {}, contact: {}, added: {} };
      let overall = 0;
      for (const r of facetRows as { status: string | null; contact: string; month: string | null; n: number }[]) {
        const n = Number(r.n);
        overall += n;
        if (r.status) facets.status[r.status] = (facets.status[r.status] ?? 0) + n;
        facets.contact[r.contact] = (facets.contact[r.contact] ?? 0) + n;
        if (r.month) facets.added[r.month] = (facets.added[r.month] ?? 0) + n;
      }

      const ids = rows.map(r => String(r.id));
      const { rows: branches } = ids.length
        ? await client.query(
            'SELECT * FROM hospital_branches WHERE hospital_id::text = ANY($1::text[]) ORDER BY name ASC',
            [ids],
          )
        : { rows: [] as any[] };
      const branchMap = new Map<string, any[]>();
      for (const b of branches) {
        const key = String(b.hospital_id);
        if (!branchMap.has(key)) branchMap.set(key, []);
        branchMap.get(key)!.push(b);
      }

      const hospitals = rows.map(h => ({ ...h, branches: branchMap.get(String(h.id)) || [] }));
      return { hospitals, total, overall, facets };
    });
  }

  async getHospitalById(id: string) {
    return withClient(async client => {
      await ensureHospitalColumns(client);
      const { rows: hospitals } = await client.query(
        'SELECT * FROM hospitals WHERE id = $1',
        [id],
      );
      if (hospitals.length === 0) return null;
      const { rows: branches } = await client.query(
        'SELECT * FROM hospital_branches WHERE hospital_id = $1 ORDER BY name ASC',
        [id],
      );
      return {
        ...hospitals[0],
        branches,
      };
    });
  }

  async createHospital(data: CreateHospitalInput) {
    return withClient(async client => {
      await ensureHospitalColumns(client);
      const hospitalCode = generateReferenceCode('HSP', 3);
      const address =
        data.address ||
        [data.address_line_1, data.address_line_2, data.city, data.state, data.pincode]
          .filter(Boolean)
          .join(', ') ||
        null;

      const { rows } = await client.query(
        `INSERT INTO hospitals (
          name, hospital_code, address, address_line_1, address_line_2, city, state, pincode, 
          phone, email, status, map_link, created_at, updated_at
        ) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(), NOW()) RETURNING *`,
        [
          data.name,
          hospitalCode,
          address,
          data.address_line_1 || null,
          data.address_line_2 || null,
          data.city || null,
          data.state || null,
          data.pincode || null,
          data.phone || null,
          data.email || null,
          data.status,
          data.map_link || null,
        ],
      );
      return rows[0];
    });
  }

  async updateHospital(data: UpdateHospitalInput) {
    return withClient(async client => {
      await ensureHospitalColumns(client);
      const address =
        data.address !== undefined
          ? data.address
          : [data.address_line_1, data.address_line_2, data.city, data.state, data.pincode]
              .filter(Boolean)
              .join(', ') || null;

      const { rows } = await client.query(
        `UPDATE hospitals 
         SET name = $1, address = $2, address_line_1 = $3, address_line_2 = $4, city = $5, state = $6, pincode = $7, 
             phone = $8, email = $9, status = $10,
             map_link = CASE WHEN $12::boolean THEN $13::text ELSE map_link END, updated_at = NOW() 
         WHERE id = $11 RETURNING *`,
        [
          data.name,
          address,
          data.address_line_1 || null,
          data.address_line_2 || null,
          data.city || null,
          data.state || null,
          data.pincode || null,
          data.phone || null,
          data.email || null,
          data.status,
          data.id,
          data.map_link !== undefined,
          data.map_link || null,
        ],
      );
      return rows[0] || null;
    });
  }

  async deleteHospital(id: string) {
    return withClient(async client => {
      const { rowCount } = await client.query(
        'DELETE FROM hospitals WHERE id = $1',
        [id],
      );
      return rowCount !== null && rowCount > 0;
    });
  }
}

export const hospitalsService = new HospitalsService();
