import type { PoolClient } from 'pg';

import { pool } from '@/db/pool.js';
import { ConflictError, NotFoundError, ValidationError } from '@/http/errors.js';
import { lockRoom } from '@/modules/rooms/rooms.service.js';
import type { WardScope } from '@/modules/rooms/wardAccess.js';
import { bedListSpec } from '@/modules/rooms/wards.list.js';
import { withTransaction } from '@/shared/services/transaction.helper.js';

import type { BedFilters, BedInput, BedStatus } from './beds.schema.js';

export interface Bed {
  id: string;
  branch_id: string;
  room_id: string;
  status: BedStatus;
}

const INACTIVE_ROOM = 'Please select an active room.';
const MANUAL_OCCUPIED = 'A bed becomes Occupied only when it is booked for a patient.';

const BED_SELECT = `
  SELECT d.id, d.branch_id, b.name AS branch_name, b.hospital_id, h.name AS hospital_name,
         d.room_id, r.room_number, r.room_name, r.room_type, r.floor, r.status AS room_status, d.bed_number, d.bed_type, d.status, d.description,
         d.created_at, d.updated_at
    FROM beds d
    JOIN rooms r ON r.id = d.room_id
    JOIN hospital_branches b ON b.id = d.branch_id
    LEFT JOIN hospitals h ON h.id = b.hospital_id
   WHERE d.tenant_id = $1
     AND ($2::uuid IS NULL OR d.branch_id = $2)
     AND ($3::uuid IS NULL OR d.id = $3)
     AND ($4::uuid IS NULL OR d.branch_id = $4)
     AND ($5::uuid IS NULL OR d.room_id = $5)
     AND ($6::text IS NULL OR d.status = $6)
     AND ($7::boolean = FALSE OR (d.status = 'Available' AND r.status = 'Active'))
     AND ($8::text IS NULL OR STRPOS(LOWER(CONCAT_WS(' ', d.bed_number, r.room_number, r.room_name)), LOWER($8)) > 0)
   ORDER BY d.created_at DESC`;

/** The bed, locked until the transaction ends. Lock its room first. */
export async function lockBed(client: PoolClient, scope: WardScope, id: string): Promise<Bed> {
  const { rows } = await client.query<Bed>(
    `SELECT id, branch_id, room_id, status FROM beds
      WHERE id = $1 AND tenant_id = $2 AND ($3::uuid IS NULL OR branch_id = $3)
      FOR UPDATE`,
    [id, scope.tenantId, scope.branchId],
  );
  if (!rows[0]) throw new NotFoundError('Bed');
  return rows[0];
}

async function getBed(scope: WardScope, id: string) {
  const { rows } = await pool.query(BED_SELECT, [
    scope.tenantId,
    scope.branchId,
    id,
    null,
    null,
    null,
    false,
    null,
  ]);
  if (!rows[0]) throw new NotFoundError('Bed');
  return rows[0];
}

export const bedsService = {
  getBed,

  /** Every row of the scope, for the paged table. */
  listSpec(scope: WardScope) {
    return bedListSpec(BED_SELECT, [scope.tenantId, scope.branchId, null, null, null, null, false, null]);
  },

  async listBeds(scope: WardScope, filters: BedFilters) {
    const { rows } = await pool.query(BED_SELECT, [
      scope.tenantId,
      scope.branchId,
      null,
      filters.branch_id ?? null,
      filters.room_id ?? null,
      filters.status ?? null,
      filters.bookable === 'true',
      filters.search ?? null,
    ]);
    return rows;
  },

  async createBed(scope: WardScope, data: BedInput) {
    if (data.status === 'Occupied') throw new ValidationError(MANUAL_OCCUPIED);
    const id = await withTransaction(async (client) => {
      const room = await lockRoom(client, scope, data.room_id);
      if (room.status !== 'Active') throw new ValidationError(INACTIVE_ROOM);
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO beds (tenant_id, branch_id, room_id, bed_number, bed_type, status, description)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [
          scope.tenantId,
          room.branch_id,
          room.id,
          data.bed_number,
          data.bed_type,
          data.status,
          data.description,
        ],
      );
      return rows[0]!.id;
    });
    return getBed(scope, id);
  },

  async updateBed(scope: WardScope, id: string, data: BedInput) {
    await withTransaction(async (client) => {
      const room = await lockRoom(client, scope, data.room_id);
      const bed = await lockBed(client, scope, id);
      const movingRoom = room.id !== bed.room_id;

      if (bed.status === 'Occupied') {
        // Only a discharge or a cancelled booking frees an occupied bed.
        if (data.status !== 'Occupied') {
          throw new ConflictError(
            'This bed is occupied. Discharge the patient or cancel the booking to change its status.',
          );
        }
        if (movingRoom) {
          throw new ConflictError('This bed is occupied, so it cannot be moved to another room.');
        }
      } else if (data.status === 'Occupied') {
        throw new ValidationError(MANUAL_OCCUPIED);
      }
      if (movingRoom && room.status !== 'Active') throw new ValidationError(INACTIVE_ROOM);

      await client.query(
        `UPDATE beds
            SET branch_id = $3, room_id = $4, bed_number = $5, bed_type = $6,
                status = $7, description = $8, updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [
          id,
          scope.tenantId,
          room.branch_id,
          room.id,
          data.bed_number,
          data.bed_type,
          data.status,
          data.description,
        ],
      );
    });
    return getBed(scope, id);
  },

  async deleteBed(scope: WardScope, id: string): Promise<void> {
    await withTransaction(async (client) => {
      const bed = await lockBed(client, scope, id);
      if (bed.status === 'Occupied') {
        throw new ConflictError('This bed is occupied, so it cannot be deleted.');
      }
      await client.query('DELETE FROM beds WHERE id = $1 AND tenant_id = $2', [id, scope.tenantId]);
    });
  },
};
