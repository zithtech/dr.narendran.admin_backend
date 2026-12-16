import type { PoolClient } from 'pg';

import { pool } from '@/db/pool.js';
import { ConflictError, NotFoundError, ValidationError } from '@/http/errors.js';
import { withTransaction } from '@/shared/services/transaction.helper.js';

import type { RoomFilters, RoomInput } from './rooms.schema.js';
import type { WardScope } from './wardAccess.js';
import { roomListSpec } from './wards.list.js';

export interface Room {
  id: string;
  branch_id: string;
  status: 'Active' | 'Inactive';
}

const ROOM_SELECT = `
  SELECT r.id, b.hospital_id, h.name AS hospital_name, r.branch_id, b.name AS branch_name, r.room_number, r.room_name, r.room_type,
         r.floor, r.description, r.status, r.created_at, r.updated_at,
         COUNT(d.id)::int AS bed_count,
         COUNT(d.id) FILTER (WHERE d.status = 'Available')::int AS available_beds,
         COUNT(d.id) FILTER (WHERE d.status = 'Occupied')::int AS occupied_beds
    FROM rooms r
    JOIN hospital_branches b ON b.id = r.branch_id
    LEFT JOIN hospitals h ON h.id = b.hospital_id
    LEFT JOIN beds d ON d.room_id = r.id
   WHERE r.tenant_id = $1
     AND ($2::uuid IS NULL OR r.branch_id = $2)
     AND ($3::uuid IS NULL OR r.id = $3)
     AND ($4::uuid IS NULL OR r.branch_id = $4)
     AND ($5::text IS NULL OR r.room_type = $5)
     AND ($6::text IS NULL OR r.status = $6)
     AND ($7::text IS NULL OR STRPOS(LOWER(CONCAT_WS(' ', r.room_number, r.room_name, r.floor)), LOWER($7)) > 0)
   GROUP BY r.id, b.id, h.id
   ORDER BY r.created_at DESC`;

/** The room, locked until the transaction ends. Always lock the room before its beds. */
export async function lockRoom(client: PoolClient, scope: WardScope, id: string): Promise<Room> {
  const { rows } = await client.query<Room>(
    `SELECT id, branch_id, status FROM rooms
      WHERE id = $1 AND tenant_id = $2 AND ($3::uuid IS NULL OR branch_id = $3)
      FOR UPDATE`,
    [id, scope.tenantId, scope.branchId],
  );
  if (!rows[0]) throw new NotFoundError('Room');
  return rows[0];
}

/** The branch must be an active branch of the chosen hospital that this login may work in. */
async function assertBranch(client: PoolClient, scope: WardScope, data: RoomInput): Promise<void> {
  const { rows } = await client.query(
    `SELECT 1 FROM hospital_branches
      WHERE id = $1 AND tenant_id = $2 AND ($3::uuid IS NULL OR id = $3) AND hospital_id = $4
        AND status = 'ACTIVE'`,
    [data.branch_id, scope.tenantId, scope.branchId, data.hospital_id],
  );
  if (rows.length === 0) {
    throw new ValidationError('Please select an active branch of the selected hospital.');
  }
}

async function getRoom(scope: WardScope, id: string) {
  const { rows } = await pool.query(ROOM_SELECT, [
    scope.tenantId,
    scope.branchId,
    id,
    null,
    null,
    null,
    null,
  ]);
  if (!rows[0]) throw new NotFoundError('Room');
  return rows[0];
}

export const roomsService = {
  getRoom,

  /** Every row of the scope, for the paged table. */
  listSpec(scope: WardScope) {
    return roomListSpec(ROOM_SELECT, [scope.tenantId, scope.branchId, null, null, null, null, null]);
  },

  async listRooms(scope: WardScope, filters: RoomFilters) {
    const { rows } = await pool.query(ROOM_SELECT, [
      scope.tenantId,
      scope.branchId,
      null,
      filters.branch_id ?? null,
      filters.room_type ?? null,
      filters.status ?? null,
      filters.search ?? null,
    ]);
    return rows;
  },

  /** Hospitals this login can pick; a login limited to one branch gets that branch's hospital. */
  async listHospitals(scope: WardScope) {
    const { rows } = await pool.query(
      `SELECT id, name, hospital_code FROM hospitals
        WHERE tenant_id = $1 AND status = 'ACTIVE'
          AND ($2::uuid IS NULL OR id = (SELECT hospital_id FROM hospital_branches WHERE id = $2))
        ORDER BY LOWER(name)`,
      [scope.tenantId, scope.branchId],
    );
    return rows;
  },

  /** Branches this login can pick, of one hospital when given. */
  async listBranches(scope: WardScope, hospitalId?: string) {
    const { rows } = await pool.query(
      `SELECT b.id, b.name, b.branch_code, b.hospital_id, h.name AS hospital_name
         FROM hospital_branches b
         LEFT JOIN hospitals h ON h.id = b.hospital_id
        WHERE b.tenant_id = $1 AND ($2::uuid IS NULL OR b.id = $2)
          AND ($3::uuid IS NULL OR b.hospital_id = $3) AND b.status = 'ACTIVE'
        ORDER BY LOWER(b.name)`,
      [scope.tenantId, scope.branchId, hospitalId ?? null],
    );
    return rows;
  },

  async createRoom(scope: WardScope, data: RoomInput) {
    const id = await withTransaction(async (client) => {
      await assertBranch(client, scope, data);
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO rooms (tenant_id, branch_id, room_number, room_name, room_type, floor, description, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [
          scope.tenantId,
          data.branch_id,
          data.room_number,
          data.room_name,
          data.room_type,
          data.floor,
          data.description,
          data.status,
        ],
      );
      return rows[0]!.id;
    });
    return getRoom(scope, id);
  },

  async updateRoom(scope: WardScope, id: string, data: RoomInput) {
    await withTransaction(async (client) => {
      const room = await lockRoom(client, scope, id);
      const { rows } = await client.query<{ total: number; occupied: number }>(
        `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = 'Occupied')::int AS occupied
           FROM beds WHERE room_id = $1`,
        [id],
      );
      const beds = rows[0]!;
      if (data.status === 'Inactive' && beds.occupied > 0) {
        throw new ConflictError('This room has occupied beds, so it cannot be made inactive.');
      }
      if (data.branch_id !== room.branch_id) {
        if (beds.total > 0) {
          throw new ConflictError('This room has beds, so it cannot be moved to another branch.');
        }
        await assertBranch(client, scope, data);
      }
      await client.query(
        `UPDATE rooms
            SET branch_id = $3, room_number = $4, room_name = $5, room_type = $6,
                floor = $7, description = $8, status = $9, updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [
          id,
          scope.tenantId,
          data.branch_id,
          data.room_number,
          data.room_name,
          data.room_type,
          data.floor,
          data.description,
          data.status,
        ],
      );
    });
    return getRoom(scope, id);
  },

  async deleteRoom(scope: WardScope, id: string): Promise<void> {
    await withTransaction(async (client) => {
      await lockRoom(client, scope, id);
      const { rows } = await client.query('SELECT 1 FROM beds WHERE room_id = $1 LIMIT 1', [id]);
      if (rows.length > 0) {
        throw new ConflictError('This room has beds. Delete or move its beds before deleting the room.');
      }
      await client.query('DELETE FROM rooms WHERE id = $1 AND tenant_id = $2', [id, scope.tenantId]);
    });
  },
};
