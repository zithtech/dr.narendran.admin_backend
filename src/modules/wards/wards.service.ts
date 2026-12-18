import type { PoolClient } from 'pg';

import { pool } from '@/db/pool.js';
import { ConflictError, NotFoundError } from '@/http/errors.js';
import { assertBranch } from '@/modules/rooms/rooms.service.js';
import type { WardScope } from '@/modules/rooms/wardAccess.js';
import { BED_BOOKABLE, BED_OCCUPIED } from '@/modules/rooms/wardSql.js';
import { withTransaction } from '@/shared/services/transaction.helper.js';

import type { WardFilters, WardInput } from './wards.schema.js';

interface Ward {
  id: string;
  branch_id: string;
  status: 'Active' | 'Inactive';
}

const WARD_SELECT = `
  SELECT w.id, b.hospital_id, h.name AS hospital_name, w.branch_id, b.name AS branch_name,
         w.ward_name, w.ward_code, w.description, w.status, w.created_at, w.updated_at,
         COUNT(DISTINCT r.id)::int AS room_count,
         COUNT(DISTINCT r.id) FILTER (WHERE r.status = 'Active')::int AS active_rooms,
         (SELECT COALESCE(SUM(rc.capacity), 0) FROM rooms rc WHERE rc.ward_id = w.id)::int AS capacity,
         COUNT(d.id)::int AS bed_count,
         COUNT(d.id) FILTER (WHERE ${BED_BOOKABLE})::int AS available_beds,
         COUNT(d.id) FILTER (WHERE ${BED_OCCUPIED})::int AS occupied_beds
    FROM wards w
    JOIN hospital_branches b ON b.id = w.branch_id
    LEFT JOIN hospitals h ON h.id = b.hospital_id
    LEFT JOIN rooms r ON r.ward_id = w.id
    LEFT JOIN beds d ON d.room_id = r.id
   WHERE w.tenant_id = $1
     AND ($2::uuid IS NULL OR w.branch_id = $2)
     AND ($3::uuid IS NULL OR w.id = $3)
     AND ($4::uuid IS NULL OR w.branch_id = $4)
     AND ($5::text IS NULL OR w.status = $5)
     AND ($6::text IS NULL OR STRPOS(LOWER(CONCAT_WS(' ', w.ward_name, w.ward_code, w.description)), LOWER($6)) > 0)
   GROUP BY w.id, b.id, h.id
   ORDER BY w.created_at DESC`;

async function lockWard(client: PoolClient, scope: WardScope, id: string): Promise<Ward> {
  const { rows } = await client.query<Ward>(
    `SELECT id, branch_id, status FROM wards
      WHERE id = $1 AND tenant_id = $2 AND ($3::uuid IS NULL OR branch_id = $3)
      FOR UPDATE`,
    [id, scope.tenantId, scope.branchId],
  );
  if (!rows[0]) throw new NotFoundError('Ward');
  return rows[0];
}

async function wardUse(client: PoolClient, id: string) {
  const { rows } = await client.query<{ rooms: number; occupied: number }>(
    `SELECT COUNT(DISTINCT r.id)::int AS rooms,
            COUNT(d.id) FILTER (WHERE ${BED_OCCUPIED})::int AS occupied
       FROM rooms r LEFT JOIN beds d ON d.room_id = r.id
      WHERE r.ward_id = $1`,
    [id],
  );
  return rows[0]!;
}

async function getWard(scope: WardScope, id: string) {
  const { rows } = await pool.query(WARD_SELECT, [
    scope.tenantId,
    scope.branchId,
    id,
    null,
    null,
    null,
  ]);
  if (!rows[0]) throw new NotFoundError('Ward');
  return rows[0];
}

export const wardsService = {
  getWard,

  async listWards(scope: WardScope, filters: WardFilters) {
    const { rows } = await pool.query(WARD_SELECT, [
      scope.tenantId,
      scope.branchId,
      null,
      filters.branch_id ?? null,
      filters.status ?? null,
      filters.search ?? null,
    ]);
    return rows;
  },

  async createWard(scope: WardScope, data: WardInput) {
    const id = await withTransaction(async (client) => {
      await assertBranch(client, scope, data);
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO wards (tenant_id, branch_id, ward_name, ward_code, description, status)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [
          scope.tenantId,
          data.branch_id,
          data.ward_name,
          data.ward_code,
          data.description,
          data.status,
        ],
      );
      return rows[0]!.id;
    });
    return getWard(scope, id);
  },

  async updateWard(scope: WardScope, id: string, data: WardInput) {
    await withTransaction(async (client) => {
      const ward = await lockWard(client, scope, id);
      const use = await wardUse(client, id);
      if (data.status === 'Inactive' && use.occupied > 0) {
        throw new ConflictError('This ward has occupied beds, so it cannot be made inactive.');
      }
      if (data.branch_id !== ward.branch_id) {
        if (use.rooms > 0) {
          throw new ConflictError('This ward has rooms, so it cannot be moved to another branch.');
        }
        await assertBranch(client, scope, data);
      }
      await client.query(
        `UPDATE wards
            SET branch_id = $3, ward_name = $4, ward_code = $5, description = $6, status = $7,
                updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [
          id,
          scope.tenantId,
          data.branch_id,
          data.ward_name,
          data.ward_code,
          data.description,
          data.status,
        ],
      );
    });
    return getWard(scope, id);
  },

  async deleteWard(scope: WardScope, id: string): Promise<void> {
    await withTransaction(async (client) => {
      await lockWard(client, scope, id);
      if ((await wardUse(client, id)).rooms > 0) {
        throw new ConflictError(
          'This ward has rooms. Move or delete its rooms before deleting the ward.',
        );
      }
      await client.query('DELETE FROM wards WHERE id = $1 AND tenant_id = $2', [
        id,
        scope.tenantId,
      ]);
    });
  },
};
