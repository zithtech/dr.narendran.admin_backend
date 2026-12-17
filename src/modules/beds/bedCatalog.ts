import { z } from 'zod';

import { pool } from '@/db/pool.js';
import { ConflictError, NotFoundError } from '@/http/errors.js';
import { idSchema, optionalText, requiredText } from '@/modules/rooms/rooms.schema.js';
import type { WardScope } from '@/modules/rooms/wardAccess.js';
import { wardHandler } from '@/modules/rooms/wardHandler.js';
import { sendCreated, sendSuccess } from '@/shared/controllers/index.js';
import { createApiRouter, requirePermission } from '@/shared/index.js';

/**
 * Bed types and bed tags: short lists each hospital keeps for itself, so they
 * share one shape (name, description, Active / Inactive) and one set of rules.
 */
export const CATALOG_STATUSES = ['Active', 'Inactive'] as const;

export const catalogSchema = z.object({
  name: requiredText('Name', 50),
  description: optionalText('Description', 500),
  status: z.enum(CATALOG_STATUSES, 'Please select a valid status').default('Active'),
});

export const catalogFilterSchema = z.object({
  status: z.enum(CATALOG_STATUSES, 'Invalid status').optional(),
});

export type CatalogInput = z.infer<typeof catalogSchema>;

/** The SQL of one list: entries, with how many beds use each. */
interface CatalogSql {
  select: string;
  insert: string;
  update: string;
  remove: string;
}

const BED_TYPE_SQL: CatalogSql = {
  select: `
    SELECT c.id, c.name, c.description, c.status, c.created_at, c.updated_at,
           (SELECT COUNT(*) FROM beds d WHERE d.bed_type_id = c.id)::int AS bed_count
      FROM bed_types c
     WHERE c.tenant_id = $1 AND ($2::uuid IS NULL OR c.id = $2) AND ($3::text IS NULL OR c.status = $3)
     ORDER BY LOWER(c.name)`,
  insert:
    'INSERT INTO bed_types (tenant_id, name, description, status) VALUES ($1, $2, $3, $4) RETURNING id',
  update: `UPDATE bed_types SET name = $3, description = $4, status = $5, updated_at = NOW()
            WHERE id = $1 AND tenant_id = $2`,
  remove: 'DELETE FROM bed_types WHERE id = $1 AND tenant_id = $2',
};

const BED_TAG_SQL: CatalogSql = {
  select: `
    SELECT c.id, c.name, c.description, c.status, c.created_at, c.updated_at,
           (SELECT COUNT(*) FROM bed_tag_links l WHERE l.tag_id = c.id)::int AS bed_count
      FROM bed_tags c
     WHERE c.tenant_id = $1 AND ($2::uuid IS NULL OR c.id = $2) AND ($3::text IS NULL OR c.status = $3)
     ORDER BY LOWER(c.name)`,
  insert:
    'INSERT INTO bed_tags (tenant_id, name, description, status) VALUES ($1, $2, $3, $4) RETURNING id',
  update: `UPDATE bed_tags SET name = $3, description = $4, status = $5, updated_at = NOW()
            WHERE id = $1 AND tenant_id = $2`,
  remove: 'DELETE FROM bed_tags WHERE id = $1 AND tenant_id = $2',
};

/** label: the entry's name in messages, e.g. "bed type". */
function catalogService(sql: CatalogSql, label: string) {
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

    async create(scope: WardScope, data: CatalogInput) {
      const { rows } = await pool.query<{ id: string }>(sql.insert, [
        scope.tenantId,
        data.name,
        data.description,
        data.status,
      ]);
      return get(scope, rows[0]!.id);
    },

    async update(scope: WardScope, id: string, data: CatalogInput) {
      const { rowCount } = await pool.query(sql.update, [
        id,
        scope.tenantId,
        data.name,
        data.description,
        data.status,
      ]);
      if (!rowCount) throw new NotFoundError(notFound);
      return get(scope, id);
    },

    async remove(scope: WardScope, id: string): Promise<void> {
      const entry = (await get(scope, id)) as { bed_count: number };
      if (entry.bed_count > 0) {
        throw new ConflictError(`This ${label} is used by beds. Mark it Inactive instead.`);
      }
      await pool.query(sql.remove, [id, scope.tenantId]);
    },
  };
}

export const bedTypesService = catalogService(BED_TYPE_SQL, 'bed type');
export const bedTagsService = catalogService(BED_TAG_SQL, 'bed tag');

function catalogRouter(service: ReturnType<typeof catalogService>, label: string) {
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
      sendCreated(res, await service.create(scope, catalogSchema.parse(req.body)));
    }),
  );
  router.put(
    '/:id',
    requirePermission('BEDS', 'update'),
    wardHandler(`Failed to update ${label}`, async (scope, req, res) => {
      const id = idSchema.parse(req.params['id']);
      sendSuccess(res, await service.update(scope, id, catalogSchema.parse(req.body)));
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

export const bedTypesRouter = catalogRouter(bedTypesService, 'bed type');
export const bedTagsRouter = catalogRouter(bedTagsService, 'bed tag');
