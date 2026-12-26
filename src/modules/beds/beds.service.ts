import type { PoolClient } from 'pg';

import { pool } from '@/db/pool.js';
import { ConflictError, NotFoundError, ValidationError } from '@/http/errors.js';
import { lockRoom, type Room } from '@/modules/rooms/rooms.service.js';
import type { WardScope } from '@/modules/rooms/wardAccess.js';
import { bedListSpec } from '@/modules/rooms/wards.list.js';
import { BED_BOOKABLE, BED_OCCUPIED } from '@/modules/rooms/wardSql.js';
import { withTransaction } from '@/shared/services/transaction.helper.js';

import type { BedFilters, BedInput, BedStatus } from './beds.schema.js';

export interface Bed {
  id: string;
  branch_id: string;
  room_id: string;
  status: BedStatus;
  /** A patient is in the bed (an open bed assignment). */
  occupied: boolean;
}

const BED_SELECT = `
  SELECT d.id, d.branch_id, b.name AS branch_name, b.hospital_id, h.name AS hospital_name,
         r.ward_id, w.ward_name, w.ward_code, w.status AS ward_status,
         d.room_id, r.room_number, r.room_name, r.room_type, r.floor, r.status AS room_status,
         r.layout_rows, r.layout_columns,
         d.bed_number, d.bed_name, d.bed_type_id, t.name AS bed_type, d.row_position, d.column_position,
         d.status, d.description, d.created_at, d.updated_at,
         CASE WHEN ${BED_OCCUPIED} THEN 'Occupied' ELSE 'Available' END AS occupancy,
         ${BED_BOOKABLE} AS bookable,
         (SELECT COALESCE(json_agg(json_build_object('id', g.id, 'name', g.name, 'status', g.status)
                                   ORDER BY LOWER(g.name)), '[]'::json)
            FROM bed_tag_links l JOIN bed_tags g ON g.id = l.tag_id
           WHERE l.bed_id = d.id) AS tags
    FROM beds d
    JOIN rooms r ON r.id = d.room_id
    JOIN hospital_branches b ON b.id = d.branch_id
    LEFT JOIN hospitals h ON h.id = b.hospital_id
    LEFT JOIN wards w ON w.id = r.ward_id
    LEFT JOIN bed_types t ON t.id = d.bed_type_id
   WHERE d.tenant_id = $1
     AND ($2::uuid IS NULL OR d.branch_id = $2)
     AND ($3::uuid IS NULL OR d.id = $3)
     AND ($4::uuid IS NULL OR d.branch_id = $4)
     AND ($5::uuid IS NULL OR d.room_id = $5)
     AND ($6::text IS NULL OR d.status = $6)
     AND ($7::boolean = FALSE OR ${BED_BOOKABLE})
     AND ($8::text IS NULL OR STRPOS(LOWER(CONCAT_WS(' ', d.bed_number, d.bed_name, r.room_number, r.room_name,
                                                     w.ward_name, t.name)), LOWER($8)) > 0)
     AND ($9::uuid IS NULL OR r.ward_id = $9)
     AND ($10::text IS NULL OR (CASE WHEN ${BED_OCCUPIED} THEN 'Occupied' ELSE 'Available' END) = $10)
     AND ($11::uuid IS NULL OR d.bed_type_id = $11)
     AND ($12::uuid IS NULL OR EXISTS (SELECT 1 FROM bed_tag_links lt WHERE lt.bed_id = d.id AND lt.tag_id = $12))
   ORDER BY d.created_at DESC`;

/** The bed, locked until the transaction ends. Lock its room first. */
export async function lockBed(client: PoolClient, scope: WardScope, id: string): Promise<Bed> {
  const { rows } = await client.query<Bed>(
    `SELECT d.id, d.branch_id, d.room_id, d.status, ${BED_OCCUPIED} AS occupied
       FROM beds d
      WHERE d.id = $1 AND d.tenant_id = $2 AND ($3::uuid IS NULL OR d.branch_id = $3)
      FOR UPDATE`,
    [id, scope.tenantId, scope.branchId],
  );
  if (!rows[0]) throw new NotFoundError('Bed');
  return rows[0];
}

/** The room takes new beds only while it, and its ward, are active. */
function assertRoomInUse(room: Room): void {
  if (room.status !== 'Active') throw new ValidationError('Please select an active room.');
  if (room.ward_status === 'Inactive') {
    throw new ValidationError('The ward of this room is inactive. Please select another room.');
  }
}

function assertPosition(room: Room, data: BedInput): void {
  if (data.row_position > room.layout_rows || data.column_position > room.layout_columns) {
    throw new ValidationError(
      `The room's bed layout has ${room.layout_rows} rows and ${room.layout_columns} columns. Please pick a position inside it.`,
    );
  }
}

async function assertCapacity(client: PoolClient, room: Room, exceptBedId: string | null) {
  const { rows } = await client.query<{ beds: number }>(
    'SELECT COUNT(*)::int AS beds FROM beds WHERE room_id = $1 AND ($2::uuid IS NULL OR id <> $2)',
    [room.id, exceptBedId],
  );
  if (rows[0]!.beds >= room.capacity) {
    throw new ConflictError(
      `This room is full: it holds ${room.capacity} beds. Increase its capacity to add another bed.`,
    );
  }
}

/**
 * Bed types and tags must be this hospital's; ones newly given to the bed must be active.
 * The bed type must be one used in the room's type, and every tag one its type allows.
 *
 * The type and tags are locked FOR SHARE first, in statements of their own, and read
 * after: a change to the type's room types or tags (bedCatalog.ts, which locks the type
 * FOR UPDATE) either finishes before and is seen here, or waits until this bed is saved
 * and then sees the bed. Taken after the room and bed, as lockRoom describes.
 */
async function assertCatalog(
  client: PoolClient,
  scope: WardScope,
  room: Room,
  data: BedInput,
  current: { bed_type_id: string | null; tag_ids: string[] } | null,
): Promise<void> {
  if (data.bed_type_id) {
    await client.query('SELECT 1 FROM bed_types WHERE id = $1 AND tenant_id = $2 FOR SHARE', [
      data.bed_type_id,
      scope.tenantId,
    ]);
  }
  if (data.tag_ids.length > 0) {
    await client.query(
      `SELECT 1 FROM bed_tags WHERE id = ANY($1::uuid[]) AND tenant_id = $2
        ORDER BY id FOR SHARE`,
      [data.tag_ids, scope.tenantId],
    );
  }
  if (!data.bed_type_id) {
    if (data.tag_ids.length > 0) {
      throw new ValidationError('Please select a bed type before adding bed tags.');
    }
  } else {
    const { rows } = await client.query<{
      name: string;
      status: string;
      room_types: string[];
      tag_ids: string[];
    }>(
      `SELECT t.name, t.status, t.room_types,
              COALESCE(ARRAY(SELECT x.tag_id FROM bed_type_tags x WHERE x.bed_type_id = t.id), '{}')
                AS tag_ids
         FROM bed_types t WHERE t.id = $1 AND t.tenant_id = $2`,
      [data.bed_type_id, scope.tenantId],
    );
    const type = rows[0];
    const newType = data.bed_type_id !== current?.bed_type_id;
    if (!type || (newType && type.status !== 'Active')) {
      throw new ValidationError('Please select an active bed type.');
    }
    if (!type.room_types.includes(room.room_type)) {
      throw new ValidationError(
        `${type.name} beds are not used in ${room.room_type} rooms. Please select another bed type, or allow it under Bed types.`,
      );
    }
    if (data.tag_ids.some((id) => !type.tag_ids.includes(id))) {
      throw new ValidationError(
        `Some of the selected tags are not used with ${type.name} beds. Please select from its tags.`,
      );
    }
  }
  const newTags = data.tag_ids.filter((id) => !current?.tag_ids.includes(id));
  if (newTags.length > 0) {
    const { rows } = await client.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM bed_tags
        WHERE id = ANY($1::uuid[]) AND tenant_id = $2 AND status = 'Active'`,
      [newTags, scope.tenantId],
    );
    if (rows[0]!.n !== newTags.length) throw new ValidationError('Please select active bed tags.');
  }
}

async function saveTags(client: PoolClient, scope: WardScope, bedId: string, tagIds: string[]) {
  await client.query(
    'DELETE FROM bed_tag_links WHERE bed_id = $1 AND NOT (tag_id = ANY($2::uuid[]))',
    [bedId, tagIds],
  );
  if (tagIds.length > 0) {
    await client.query(
      `INSERT INTO bed_tag_links (bed_id, tag_id, tenant_id)
       SELECT $1, UNNEST($2::uuid[]), $3
       ON CONFLICT DO NOTHING`,
      [bedId, tagIds, scope.tenantId],
    );
  }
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
    null,
    null,
    null,
    null,
  ]);
  if (!rows[0]) throw new NotFoundError('Bed');
  return rows[0];
}

export const bedsService = {
  getBed,

  /** Every row of the scope, for the paged table. */
  listSpec(scope: WardScope) {
    return bedListSpec(BED_SELECT, [scope.tenantId, scope.branchId, null, null, null, null, false, null, null, null, null, null]);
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
      filters.ward_id ?? null,
      filters.occupancy ?? null,
      filters.bed_type_id ?? null,
      filters.tag_id ?? null,
    ]);
    return rows;
  },

  async createBed(scope: WardScope, data: BedInput) {
    const id = await withTransaction(async (client) => {
      const room = await lockRoom(client, scope, data.room_id);
      assertRoomInUse(room);
      assertPosition(room, data);
      await assertCapacity(client, room, null);
      await assertCatalog(client, scope, room, data, null);
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO beds (tenant_id, branch_id, room_id, bed_number, bed_name, bed_type_id,
                           row_position, column_position, status, description)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [
          scope.tenantId,
          room.branch_id,
          room.id,
          data.bed_number,
          data.bed_name,
          data.bed_type_id,
          data.row_position,
          data.column_position,
          data.status,
          data.description,
        ],
      );
      const bedId = rows[0]!.id;
      await saveTags(client, scope, bedId, data.tag_ids);
      return bedId;
    });
    return getBed(scope, id);
  },

  async updateBed(scope: WardScope, id: string, data: BedInput) {
    await withTransaction(async (client) => {
      const room = await lockRoom(client, scope, data.room_id);
      const bed = await lockBed(client, scope, id);
      const movingRoom = room.id !== bed.room_id;

      if (bed.occupied) {
        // Only a discharge, transfer or cancelled admission frees an occupied bed.
        if (data.status !== 'Active') {
          throw new ConflictError(
            'A patient is in this bed, so it cannot be made inactive. Transfer or discharge the patient first.',
          );
        }
        if (movingRoom) {
          throw new ConflictError(
            'A patient is in this bed, so it cannot be moved to another room.',
          );
        }
      }
      if (movingRoom) {
        assertRoomInUse(room);
        await assertCapacity(client, room, id);
      }
      assertPosition(room, data);

      const { rows: current } = await client.query<{
        bed_type_id: string | null;
        tag_ids: string[];
      }>(
        `SELECT d.bed_type_id,
                COALESCE(ARRAY(SELECT tag_id FROM bed_tag_links WHERE bed_id = d.id), '{}') AS tag_ids
           FROM beds d WHERE d.id = $1`,
        [id],
      );
      await assertCatalog(client, scope, room, data, current[0] ?? null);

      await client.query(
        `UPDATE beds
            SET branch_id = $3, room_id = $4, bed_number = $5, bed_name = $6, bed_type_id = $7,
                row_position = $8, column_position = $9, status = $10, description = $11,
                updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [
          id,
          scope.tenantId,
          room.branch_id,
          room.id,
          data.bed_number,
          data.bed_name,
          data.bed_type_id,
          data.row_position,
          data.column_position,
          data.status,
          data.description,
        ],
      );
      await saveTags(client, scope, id, data.tag_ids);
    });
    return getBed(scope, id);
  },

  async deleteBed(scope: WardScope, id: string): Promise<void> {
    await withTransaction(async (client) => {
      const bed = await lockBed(client, scope, id);
      if (bed.occupied) {
        throw new ConflictError('A patient is in this bed, so it cannot be deleted.');
      }
      await client.query('DELETE FROM beds WHERE id = $1 AND tenant_id = $2', [id, scope.tenantId]);
    });
  },
};
