import type { PoolClient } from 'pg';
import { z } from 'zod';

import { pool } from '@/db/pool.js';
import { ConflictError, NotFoundError, ValidationError } from '@/http/errors.js';
import { idSchema, optionalText, requiredText, ROOM_TYPES } from '@/modules/rooms/rooms.schema.js';
import type { WardScope } from '@/modules/rooms/wardAccess.js';
import { wardHandler } from '@/modules/rooms/wardHandler.js';
import { sendCreated, sendSuccess } from '@/shared/controllers/index.js';
import { createApiRouter, requirePermission } from '@/shared/index.js';
import { withTransaction } from '@/shared/services/transaction.helper.js';

/**
 * Bed types and bed tags: short lists each hospital keeps for itself, so they
 * share one shape (name, description, Active / Inactive) and one set of rules.
 * A bed type also says which room types it is used in and which tags its beds
 * can carry; beds are checked against both.
 */
export const CATALOG_STATUSES = ['Active', 'Inactive'] as const;

const unique = <T>(items: T[]) => [...new Set(items)];

export const catalogSchema = z.object({
  name: requiredText('Name', 50),
  description: optionalText('Description', 500),
  status: z.enum(CATALOG_STATUSES, 'Please select a valid status').default('Active'),
});

export const bedTypeSchema = catalogSchema.extend({
  room_types: z
    .array(z.enum(ROOM_TYPES, 'Invalid room type'), 'Please select the room types')
    .min(1, 'Please select at least one room type')
    .transform(unique),
  tag_ids: z.array(idSchema).default([]).transform(unique),
});

export const catalogFilterSchema = z.object({
  status: z.enum(CATALOG_STATUSES, 'Invalid status').optional(),
});

export type CatalogInput = z.infer<typeof catalogSchema>;
export type BedTypeInput = z.infer<typeof bedTypeSchema>;

/** The SQL of one list: entries, with how many beds use each. */
interface CatalogSql {
  select: string;
  /** Locks one entry FOR UPDATE. */
  lock: string;
  /** Beds using one entry; run after the lock, as a statement of its own, so it sees them all. */
  bedCount: string;
  insert: string;
  update: string;
  remove: string;
}

const BED_TYPE_SQL: CatalogSql = {
  select: `
    SELECT c.id, c.name, c.description, c.status, c.room_types, c.created_at, c.updated_at,
           (SELECT COUNT(*) FROM beds d WHERE d.bed_type_id = c.id)::int AS bed_count,
           COALESCE(ARRAY(SELECT x.tag_id FROM bed_type_tags x JOIN bed_tags g ON g.id = x.tag_id
                           WHERE x.bed_type_id = c.id ORDER BY LOWER(g.name)), '{}') AS tag_ids
      FROM bed_types c
     WHERE c.tenant_id = $1 AND ($2::uuid IS NULL OR c.id = $2) AND ($3::text IS NULL OR c.status = $3)
     ORDER BY LOWER(c.name)`,
  insert: `INSERT INTO bed_types (tenant_id, name, description, status, room_types)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
  update: `UPDATE bed_types SET name = $3, description = $4, status = $5, room_types = $6, updated_at = NOW()
            WHERE id = $1 AND tenant_id = $2`,
  lock: 'SELECT 1 FROM bed_types WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
  bedCount: 'SELECT COUNT(*)::int AS bed_count FROM beds WHERE bed_type_id = $1',
  remove: 'DELETE FROM bed_types WHERE id = $1 AND tenant_id = $2',
};

const BED_TAG_SQL: CatalogSql = {
  select: `
    SELECT c.id, c.name, c.description, c.status, c.created_at, c.updated_at,
           (SELECT COUNT(*) FROM bed_tag_links l WHERE l.tag_id = c.id)::int AS bed_count,
           COALESCE(ARRAY(SELECT x.bed_type_id FROM bed_type_tags x WHERE x.tag_id = c.id), '{}')
             AS bed_type_ids
      FROM bed_tags c
     WHERE c.tenant_id = $1 AND ($2::uuid IS NULL OR c.id = $2) AND ($3::text IS NULL OR c.status = $3)
     ORDER BY LOWER(c.name)`,
  insert:
    'INSERT INTO bed_tags (tenant_id, name, description, status) VALUES ($1, $2, $3, $4) RETURNING id',
  update: `UPDATE bed_tags SET name = $3, description = $4, status = $5, updated_at = NOW()
            WHERE id = $1 AND tenant_id = $2`,
  lock: 'SELECT 1 FROM bed_tags WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
  bedCount: 'SELECT COUNT(*)::int AS bed_count FROM bed_tag_links WHERE tag_id = $1',
  remove: 'DELETE FROM bed_tags WHERE id = $1 AND tenant_id = $2',
};

/** What a list adds to the shared rules: more columns, and checks and links on save. */
interface CatalogExtension<T extends CatalogInput> {
  /** Values after name, description and status, in the order of the insert / update. */
  values: (data: T) => unknown[];
  /** Runs in the save's transaction; `id` is null before the entry exists. */
  beforeSave?: (client: PoolClient, scope: WardScope, id: string | null, data: T) => Promise<void>;
  afterSave?: (client: PoolClient, scope: WardScope, id: string, data: T) => Promise<void>;
}

/** label: the entry's name in messages, e.g. "bed type". */
function catalogService<T extends CatalogInput>(
  sql: CatalogSql,
  label: string,
  extension: CatalogExtension<T> = { values: () => [] },
) {
  const notFound = label.charAt(0).toUpperCase() + label.slice(1);

  async function get(scope: WardScope, id: string) {
    const { rows } = await pool.query(sql.select, [scope.tenantId, id, null]);
    if (!rows[0]) throw new NotFoundError(notFound);
    return rows[0];
  }

  return {
    get,

    async list(scope: WardScope, status?: string) {
      const { rows } = await pool.query(sql.select, [scope.tenantId, null, status ?? null]);
      return rows;
    },

    async create(scope: WardScope, data: T) {
      const id = await withTransaction(async (client) => {
        await extension.beforeSave?.(client, scope, null, data);
        const { rows } = await client.query<{ id: string }>(sql.insert, [
          scope.tenantId,
          data.name,
          data.description,
          data.status,
          ...extension.values(data),
        ]);
        const newId = rows[0]!.id;
        await extension.afterSave?.(client, scope, newId, data);
        return newId;
      });
      return get(scope, id);
    },

    async update(scope: WardScope, id: string, data: T) {
      await withTransaction(async (client) => {
        // Locked before anything is checked: beds being saved hold their type and tags
        // FOR SHARE (beds.service.ts), so the checks below see every bed that uses it.
        const locked = await client.query(sql.lock, [id, scope.tenantId]);
        if (!locked.rowCount) throw new NotFoundError(notFound);
        await extension.beforeSave?.(client, scope, id, data);
        const { rowCount } = await client.query(sql.update, [
          id,
          scope.tenantId,
          data.name,
          data.description,
          data.status,
          ...extension.values(data),
        ]);
        if (!rowCount) throw new NotFoundError(notFound);
        await extension.afterSave?.(client, scope, id, data);
      });
      return get(scope, id);
    },

    async remove(scope: WardScope, id: string): Promise<void> {
      await withTransaction(async (client) => {
        // Counted under the lock, so no bed can take the entry between the count and the delete.
        const { rowCount } = await client.query(sql.lock, [id, scope.tenantId]);
        if (!rowCount) throw new NotFoundError(notFound);
        const { rows } = await client.query<{ bed_count: number }>(sql.bedCount, [id]);
        if (rows[0]!.bed_count > 0) {
          throw new ConflictError(`This ${label} is used by beds. Mark it Inactive instead.`);
        }
        await client.query(sql.remove, [id, scope.tenantId]);
      });
    },
  };
}

/**
 * A bed type's room types and tags may only shrink past what its beds use: a bed must
 * stay in a room type its type allows, and keep only tags its type allows.
 */
async function checkBedTypeLinks(
  client: PoolClient,
  scope: WardScope,
  id: string | null,
  data: BedTypeInput,
) {
  if (data.tag_ids.length > 0) {
    const { rows } = await client.query<{ n: number }>(
      'SELECT COUNT(*)::int AS n FROM bed_tags WHERE id = ANY($1::uuid[]) AND tenant_id = $2',
      [data.tag_ids, scope.tenantId],
    );
    if (rows[0]!.n !== data.tag_ids.length)
      throw new ValidationError('Please select valid bed tags.');
  }
  if (!id) return;

  const { rows: rooms } = await client.query<{ room_type: string; beds: number }>(
    `SELECT r.room_type, COUNT(*)::int AS beds
       FROM beds d JOIN rooms r ON r.id = d.room_id
      WHERE d.bed_type_id = $1 AND d.tenant_id = $2 AND NOT (r.room_type = ANY($3::text[]))
      GROUP BY r.room_type ORDER BY r.room_type`,
    [id, scope.tenantId, data.room_types],
  );
  if (rooms.length > 0) {
    const list = rooms.map((r) => `${r.beds} in ${r.room_type} rooms`).join(', ');
    throw new ConflictError(
      `Beds of this type are in room types you removed (${list}). Change those beds' type first.`,
    );
  }

  const { rows: tags } = await client.query<{ name: string; beds: number }>(
    `SELECT g.name, COUNT(*)::int AS beds
       FROM bed_tag_links l
       JOIN beds d ON d.id = l.bed_id
       JOIN bed_tags g ON g.id = l.tag_id
      WHERE d.bed_type_id = $1 AND d.tenant_id = $2 AND NOT (l.tag_id = ANY($3::uuid[]))
      GROUP BY g.name ORDER BY g.name`,
    [id, scope.tenantId, data.tag_ids],
  );
  if (tags.length > 0) {
    const list = tags.map((t) => `${t.name} on ${t.beds} bed${t.beds === 1 ? '' : 's'}`).join(', ');
    throw new ConflictError(
      `Beds of this type carry tags you removed (${list}). Take the tags off those beds first.`,
    );
  }
}

async function saveBedTypeTags(
  client: PoolClient,
  scope: WardScope,
  id: string,
  data: BedTypeInput,
) {
  await client.query(
    'DELETE FROM bed_type_tags WHERE bed_type_id = $1 AND NOT (tag_id = ANY($2::uuid[]))',
    [id, data.tag_ids],
  );
  if (data.tag_ids.length > 0) {
    await client.query(
      `INSERT INTO bed_type_tags (bed_type_id, tag_id, tenant_id)
       SELECT $1, UNNEST($2::uuid[]), $3
       ON CONFLICT DO NOTHING`,
      [id, data.tag_ids, scope.tenantId],
    );
  }
}

export const bedTypesService = catalogService<BedTypeInput>(BED_TYPE_SQL, 'bed type', {
  values: (data) => [data.room_types],
  beforeSave: checkBedTypeLinks,
  afterSave: saveBedTypeTags,
});
export const bedTagsService = catalogService<CatalogInput>(BED_TAG_SQL, 'bed tag');

function catalogRouter<T extends CatalogInput>(
  service: ReturnType<typeof catalogService<T>>,
  schema: z.ZodType<T>,
  label: string,
) {
  const router = createApiRouter();
  // Managed with the Bed Management permission; the admission screen shows them too.
  const canRead = requirePermission('BEDS', 'read', ['ROOMS', 'BED_BOOKINGS']);

  router.get(
    '/',
    canRead,
    wardHandler(`Failed to fetch ${label}s`, async (scope, req, res) => {
      sendSuccess(res, await service.list(scope, catalogFilterSchema.parse(req.query).status));
    }),
  );
  router.get(
    '/:id',
    canRead,
    wardHandler(`Failed to fetch ${label}`, async (scope, req, res) => {
      sendSuccess(res, await service.get(scope, idSchema.parse(req.params['id'])));
    }),
  );
  router.post(
    '/',
    requirePermission('BEDS', 'create'),
    wardHandler(`Failed to create ${label}`, async (scope, req, res) => {
      sendCreated(res, await service.create(scope, schema.parse(req.body)));
    }),
  );
  router.put(
    '/:id',
    requirePermission('BEDS', 'update'),
    wardHandler(`Failed to update ${label}`, async (scope, req, res) => {
      const id = idSchema.parse(req.params['id']);
      sendSuccess(res, await service.update(scope, id, schema.parse(req.body)));
    }),
  );
  router.delete(
    '/:id',
    requirePermission('BEDS', 'delete'),
    wardHandler(`Failed to delete ${label}`, async (scope, req, res) => {
      const id = idSchema.parse(req.params['id']);
      await service.remove(scope, id);
      sendSuccess(res, {
        status: 'success',
        message: `Deleted the ${label}`,
        id,
      });
    }),
  );
  return router;
}

export const bedTypesRouter = catalogRouter(bedTypesService, bedTypeSchema, 'bed type');
export const bedTagsRouter = catalogRouter(bedTagsService, catalogSchema, 'bed tag');
