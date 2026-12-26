import type { PoolClient } from 'pg';

import { pool } from '@/db/pool.js';
import { ConflictError, NotFoundError, ValidationError } from '@/http/errors.js';
import { withTransaction } from '@/shared/services/transaction.helper.js';

import type { RoomFilters, RoomInput } from './rooms.schema.js';
import type { WardScope } from './wardAccess.js';
import { roomListSpec } from './wards.list.js';
import { BED_BOOKABLE, BED_OCCUPIED } from './wardSql.js';

export interface Room {
  id: string;
  branch_id: string;
  ward_id: string | null;
  status: 'Active' | 'Inactive';
  room_type: RoomInput['room_type'];
  /** Null when the room has no ward (rooms made before wards existed). */
  ward_status: 'Active' | 'Inactive' | null;
  capacity: number;
  layout_rows: number;
  layout_columns: number;
}

/** Whether branch `b` still has a patient waiting for a bed, in one, or being discharged. */
const HAS_OPEN_ADMISSION = `EXISTS (
  SELECT 1 FROM bed_bookings k
   WHERE k.branch_id = b.id AND k.tenant_id = b.tenant_id
     AND k.booking_status IN ('Requested', 'Active', 'DischargeRequested'))`;

const ROOM_SELECT = `
  SELECT r.id, b.hospital_id, h.name AS hospital_name, r.branch_id, b.name AS branch_name,
         r.ward_id, w.ward_name, w.ward_code, w.status AS ward_status,
         r.room_number, r.room_name, r.room_type, r.floor, r.description, r.capacity, r.layout_rows,
         r.layout_columns, r.status, r.created_at, r.updated_at,
         COUNT(d.id)::int AS bed_count,
         COUNT(d.id) FILTER (WHERE d.status = 'Active')::int AS active_beds,
         COUNT(d.id) FILTER (WHERE ${BED_BOOKABLE})::int AS available_beds,
         COUNT(d.id) FILTER (WHERE ${BED_OCCUPIED})::int AS occupied_beds
    FROM rooms r
    JOIN hospital_branches b ON b.id = r.branch_id
    LEFT JOIN hospitals h ON h.id = b.hospital_id
    LEFT JOIN wards w ON w.id = r.ward_id
    LEFT JOIN beds d ON d.room_id = r.id
   WHERE r.tenant_id = $1
     AND ($2::uuid IS NULL OR r.branch_id = $2)
     AND ($3::uuid IS NULL OR r.id = $3)
     AND ($4::uuid IS NULL OR r.branch_id = $4)
     AND ($5::text IS NULL OR r.room_type = $5)
     AND ($6::text IS NULL OR r.status = $6)
     AND ($7::text IS NULL OR STRPOS(LOWER(CONCAT_WS(' ', r.room_number, r.room_name, r.floor, w.ward_name, w.ward_code)), LOWER($7)) > 0)
     AND ($8::uuid IS NULL OR r.ward_id = $8)
   GROUP BY r.id, b.id, h.id, w.id
   ORDER BY r.created_at DESC`;

/**
 * Holds a ward FOR SHARE until the transaction ends: it cannot be made inactive (or
 * changed) meanwhile, and a change already under way is waited for, so its status read
 * after this is the current one. Taken before any room or bed: see lockRoom.
 */
export async function lockWardShared(client: PoolClient, wardId: string | null): Promise<void> {
  if (!wardId) return;
  await client.query('SELECT 1 FROM wards WHERE id = $1 FOR SHARE', [wardId]);
}

/**
 * The room, locked until the transaction ends, together with its ward. Locks are always
 * taken in the order ward -> room -> bed -> bed type and tags, by every path, so a ward
 * being made inactive and a patient being put in one of its beds wait for each other
 * instead of both going ahead, and no two paths can deadlock.
 */
export async function lockRoom(client: PoolClient, scope: WardScope, id: string): Promise<Room> {
  // The ward comes first, so it is looked up before the room is locked; a room moved to
  // another ward in between is noticed below and its new ward locked in turn.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { rows: found } = await client.query<{ ward_id: string | null }>(
      `SELECT ward_id FROM rooms
        WHERE id = $1 AND tenant_id = $2 AND ($3::uuid IS NULL OR branch_id = $3)`,
      [id, scope.tenantId, scope.branchId],
    );
    if (!found[0]) throw new NotFoundError('Room');
    await lockWardShared(client, found[0].ward_id);

    const { rows } = await client.query<Room>(
      `SELECT r.id, r.branch_id, r.ward_id, r.status, w.status AS ward_status,
              r.room_type, r.capacity, r.layout_rows, r.layout_columns
         FROM rooms r
         LEFT JOIN wards w ON w.id = r.ward_id
        WHERE r.id = $1 AND r.tenant_id = $2 AND ($3::uuid IS NULL OR r.branch_id = $3)
        FOR UPDATE OF r`,
      [id, scope.tenantId, scope.branchId],
    );
    if (!rows[0]) throw new NotFoundError('Room');
    if (rows[0].ward_id === found[0].ward_id) return rows[0];
  }
  throw new ConflictError('This room was just moved to another ward. Please try again.');
}

/** The branch must be an active branch of the chosen hospital that this login may work in. */
export async function assertBranch(
  client: PoolClient,
  scope: WardScope,
  data: { hospital_id: string; branch_id: string },
): Promise<void> {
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

/** The ward must be in the branch; a ward newly given to a room must also be active. */
async function assertWard(
  client: PoolClient,
  scope: WardScope,
  branchId: string,
  wardId: string,
): Promise<void> {
  const { rows } = await client.query<{ status: string }>(
    'SELECT status FROM wards WHERE id = $1 AND tenant_id = $2 AND branch_id = $3',
    [wardId, scope.tenantId, branchId],
  );
  if (!rows[0]) throw new ValidationError('Please select a ward of the selected branch.');
  if (rows[0].status !== 'Active') throw new ValidationError('Please select an active ward.');
}

interface RoomBeds {
  total: number;
  occupied: number;
  max_row: number;
  max_column: number;
}

async function roomBeds(client: PoolClient, roomId: string): Promise<RoomBeds> {
  const { rows } = await client.query<RoomBeds>(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE ${BED_OCCUPIED})::int AS occupied,
            COALESCE(MAX(row_position), 0)::int AS max_row,
            COALESCE(MAX(column_position), 0)::int AS max_column
       FROM beds d WHERE room_id = $1`,
    [roomId],
  );
  return rows[0]!;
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
    null,
  ]);
  if (!rows[0]) throw new NotFoundError('Room');
  return rows[0];
}

export const roomsService = {
  getRoom,

  /** Every row of the scope, for the paged table. */
  listSpec(scope: WardScope) {
    return roomListSpec(ROOM_SELECT, [scope.tenantId, scope.branchId, null, null, null, null, null, null]);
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
      filters.ward_id ?? null,
    ]);
    return rows;
  },

  /**
   * Hospitals this login can pick; a login limited to one branch gets that branch's hospital.
   * `withOpenAdmissions` also returns inactive ones that still have patients: see listBranches.
   */
  async listHospitals(scope: WardScope, withOpenAdmissions = false) {
    const { rows } = await pool.query(
      `SELECT h.id, h.name, h.hospital_code FROM hospitals h
        WHERE h.tenant_id = $1
          AND (h.status = 'ACTIVE' OR ($3::boolean AND EXISTS (
                SELECT 1 FROM hospital_branches b WHERE b.hospital_id = h.id AND ${HAS_OPEN_ADMISSION})))
          AND ($2::uuid IS NULL OR h.id = (SELECT hospital_id FROM hospital_branches WHERE id = $2))
        ORDER BY LOWER(h.name)`,
      [scope.tenantId, scope.branchId, withOpenAdmissions],
    );
    return rows;
  },

  /**
   * Branches this login can pick, of one hospital when given. Only active ones, as nothing
   * new may be added to an inactive branch. `withOpenAdmissions` also returns the inactive
   * branches that still have patients, so those can be moved, discharged or cancelled.
   */
  async listBranches(scope: WardScope, hospitalId?: string, withOpenAdmissions = false) {
    const { rows } = await pool.query(
      `SELECT b.id, b.name, b.branch_code, b.hospital_id, h.name AS hospital_name, b.status
         FROM hospital_branches b
         LEFT JOIN hospitals h ON h.id = b.hospital_id
        WHERE b.tenant_id = $1 AND ($2::uuid IS NULL OR b.id = $2)
          AND ($3::uuid IS NULL OR b.hospital_id = $3)
          AND (b.status = 'ACTIVE' OR ($4::boolean AND ${HAS_OPEN_ADMISSION}))
        ORDER BY LOWER(b.name)`,
      [scope.tenantId, scope.branchId, hospitalId ?? null, withOpenAdmissions],
    );
    return rows;
  },

  async createRoom(scope: WardScope, data: RoomInput) {
    const id = await withTransaction(async (client) => {
      await assertBranch(client, scope, data);
      await lockWardShared(client, data.ward_id);
      await assertWard(client, scope, data.branch_id, data.ward_id);
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO rooms (tenant_id, branch_id, ward_id, room_number, room_name, room_type, floor,
                            capacity, layout_rows, layout_columns, status, description)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
        [
          scope.tenantId,
          data.branch_id,
          data.ward_id,
          data.room_number,
          data.room_name,
          data.room_type,
          data.floor,
          data.capacity,
          data.layout_rows,
          data.layout_columns,
          data.status,
          data.description ?? null,
        ],
      );
      return rows[0]!.id;
    });
    return getRoom(scope, id);
  },

  async updateRoom(scope: WardScope, id: string, data: RoomInput) {
    await withTransaction(async (client) => {
      // Ward before room: the ward the room moves to cannot be made inactive meanwhile.
      await lockWardShared(client, data.ward_id);
      const room = await lockRoom(client, scope, id);
      const beds = await roomBeds(client, id);

      if (data.status === 'Inactive' && beds.occupied > 0) {
        throw new ConflictError('This room has occupied beds, so it cannot be made inactive.');
      }
      if (data.branch_id !== room.branch_id) {
        if (beds.total > 0) {
          throw new ConflictError('This room has beds, so it cannot be moved to another branch.');
        }
        await assertBranch(client, scope, data);
      }
      if (data.ward_id !== room.ward_id) {
        await assertWard(client, scope, data.branch_id, data.ward_id);
      }
      if (data.capacity < beds.total) {
        throw new ConflictError(
          `This room has ${beds.total} beds, so its capacity cannot be less than ${beds.total}.`,
        );
      }
      if (data.room_type !== room.room_type) {
        // The bed types are held until the room is saved, so none can stop being used in
        // the new room type in between (see bedCatalog.ts).
        await client.query(
          `SELECT t.id FROM bed_types t
            WHERE t.id IN (SELECT d.bed_type_id FROM beds d WHERE d.room_id = $1)
            ORDER BY t.id FOR SHARE`,
          [id],
        );
        // Each bed's type must be one used in the new room type.
        const { rows: misfits } = await client.query<{ name: string; beds: number }>(
          `SELECT t.name, COUNT(*)::int AS beds
             FROM beds d JOIN bed_types t ON t.id = d.bed_type_id
            WHERE d.room_id = $1 AND NOT ($2 = ANY(t.room_types))
            GROUP BY t.name ORDER BY t.name`,
          [id, data.room_type],
        );
        if (misfits.length > 0) {
          const list = misfits.map((m) => `${m.beds} ${m.name}`).join(', ');
          throw new ConflictError(
            `This room has beds of a type not used in ${data.room_type} rooms (${list}). Change those beds' type first, or allow the type in ${data.room_type} rooms under Bed types.`,
          );
        }
      }
      // Every bed, occupied or not, keeps its position: the layout must still hold it.
      if (data.layout_rows < beds.max_row || data.layout_columns < beds.max_column) {
        throw new ConflictError(
          `A bed sits at row ${beds.max_row} or column ${beds.max_column}. Move it before making the layout smaller.`,
        );
      }

      await client.query(
        `UPDATE rooms
            SET branch_id = $3, ward_id = $4, room_number = $5, room_name = $6, room_type = $7,
                floor = $8, capacity = $9, layout_rows = $10, layout_columns = $11,
                status = $12,
                description = CASE WHEN $13::boolean THEN description ELSE $14 END,
                updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [
          id,
          scope.tenantId,
          data.branch_id,
          data.ward_id,
          data.room_number,
          data.room_name,
          data.room_type,
          data.floor,
          data.capacity,
          data.layout_rows,
          data.layout_columns,
          data.status,
          // Left out (the room form no longer has it), the description stays as it is.
          data.description === undefined,
          data.description ?? null,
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
        throw new ConflictError(
          'This room has beds. Delete or move its beds before deleting the room.',
        );
      }
      await client.query('DELETE FROM rooms WHERE id = $1 AND tenant_id = $2', [
        id,
        scope.tenantId,
      ]);
    });
  },
};
