import type { PoolClient } from 'pg';

import { pool } from '@/db/pool.js';
import { ConflictError, NotFoundError, ValidationError } from '@/http/errors.js';
import { lockBed } from '@/modules/beds/beds.service.js';
import { lockRoom } from '@/modules/rooms/rooms.service.js';
import type { WardScope } from '@/modules/rooms/wardAccess.js';
import { bookingListSpec } from '@/modules/rooms/wards.list.js';
import { withTransaction } from '@/shared/services/transaction.helper.js';

import type {
  BookingFilters,
  BookingStatus,
  CreateBookingInput,
  UpdateBookingInput,
} from './bed_bookings.schema.js';

interface LockedBooking {
  bed_id: string;
  admission_date: Date;
  booking_status: BookingStatus;
}

const BOOKING_SELECT = `
  SELECT k.id, k.branch_id, b.name AS branch_name, h.name AS hospital_name, k.patient_id, p.name AS patient_name,
         p.phone AS patient_phone, COALESCE(p.patient_code, p.patient_id) AS patient_code,
         k.room_id, r.room_number, r.room_name, r.room_type, r.floor, k.bed_id, d.bed_number, d.bed_type,
         k.admission_date, k.discharge_date, k.booking_status, k.remarks, k.created_at, k.updated_at
    FROM bed_bookings k
    JOIN hospital_branches b ON b.id = k.branch_id
    LEFT JOIN hospitals h ON h.id = b.hospital_id
    JOIN patients p ON p.id = k.patient_id
    JOIN rooms r ON r.id = k.room_id
    JOIN beds d ON d.id = k.bed_id
   WHERE k.tenant_id = $1
     AND ($2::uuid IS NULL OR k.branch_id = $2)
     AND ($3::uuid IS NULL OR k.id = $3)
     AND ($4::uuid IS NULL OR k.branch_id = $4)
     AND ($5::uuid IS NULL OR k.patient_id = $5)
     AND ($6::uuid IS NULL OR k.room_id = $6)
     AND ($7::uuid IS NULL OR k.bed_id = $7)
     AND ($8::text IS NULL OR k.booking_status = $8)
     AND ($9::text IS NULL OR STRPOS(LOWER(CONCAT_WS(' ', p.name, p.phone, p.patient_code, p.patient_id,
                                                     r.room_number, r.room_name, d.bed_number)), LOWER($9)) > 0)
   ORDER BY k.created_at DESC`;

async function getBooking(scope: WardScope, id: string) {
  const { rows } = await pool.query(BOOKING_SELECT, [
    scope.tenantId,
    scope.branchId,
    id,
    null,
    null,
    null,
    null,
    null,
    null,
  ]);
  if (!rows[0]) throw new NotFoundError('Booking');
  return rows[0];
}

async function lockActiveBooking(
  client: PoolClient,
  scope: WardScope,
  id: string,
  action: string,
): Promise<LockedBooking> {
  const { rows } = await client.query<LockedBooking>(
    `SELECT bed_id, admission_date, booking_status FROM bed_bookings
      WHERE id = $1 AND tenant_id = $2 AND ($3::uuid IS NULL OR branch_id = $3)
      FOR UPDATE`,
    [id, scope.tenantId, scope.branchId],
  );
  const booking = rows[0];
  if (!booking) throw new NotFoundError('Booking');
  if (booking.booking_status !== 'Active') {
    throw new ConflictError(
      `This booking is already ${booking.booking_status.toLowerCase()}, so it cannot be ${action}.`,
    );
  }
  return booking;
}

/** Frees the bed of a closed booking. A bed or room taken out of use stays out of use. */
async function releaseBed(client: PoolClient, bedId: string): Promise<void> {
  await client.query(
    `UPDATE beds d
        SET status = CASE WHEN r.status = 'Active' THEN 'Available' ELSE 'Inactive' END,
            updated_at = NOW()
       FROM rooms r
      WHERE d.id = $1 AND r.id = d.room_id AND d.status = 'Occupied'`,
    [bedId],
  );
}

export const bedBookingsService = {
  getBooking,

  /** Every row of the scope, for the paged table. */
  listSpec(scope: WardScope) {
    return bookingListSpec(BOOKING_SELECT, [scope.tenantId, scope.branchId, null, null, null, null, null, null, null]);
  },

  async listBookings(scope: WardScope, filters: BookingFilters) {
    const { rows } = await pool.query(BOOKING_SELECT, [
      scope.tenantId,
      scope.branchId,
      null,
      filters.branch_id ?? null,
      filters.patient_id ?? null,
      filters.room_id ?? null,
      filters.bed_id ?? null,
      filters.booking_status ?? null,
      filters.search ?? null,
    ]);
    return rows;
  },

  /** Active patients of the branch, plus patients not assigned to any branch yet. */
  async listPatients(scope: WardScope, branchId: string) {
    const { rows } = await pool.query(
      `SELECT id, name, phone, COALESCE(patient_code, patient_id) AS patient_code
         FROM patients
        WHERE tenant_id = $1
          AND ($2::uuid IS NULL OR $2::uuid = $3::uuid)
          AND (branch_id = $3 OR branch_id IS NULL)
          AND status = 'ACTIVE'
        ORDER BY name`,
      [scope.tenantId, scope.branchId, branchId],
    );
    return rows;
  },

  async createBooking(scope: WardScope, data: CreateBookingInput) {
    const id = await withTransaction(async (client) => {
      // Locking the room and bed makes a second booking of the same bed wait here,
      // then fail the status check below.
      const room = await lockRoom(client, scope, data.room_id);
      const bed = await lockBed(client, scope, data.bed_id);
      if (room.branch_id !== data.branch_id) {
        throw new ValidationError('The selected room does not belong to the selected branch.');
      }
      if (bed.room_id !== room.id) {
        throw new ValidationError('The selected bed does not belong to the selected room.');
      }
      if (room.status !== 'Active') {
        throw new ConflictError('This room is inactive, so its beds cannot be booked.');
      }
      if (bed.status !== 'Available') {
        throw new ConflictError(
          `This bed is not available (${bed.status}). Please select another bed.`,
        );
      }

      const { rows: patients } = await client.query(
        `SELECT 1 FROM patients
          WHERE id = $1 AND tenant_id = $2 AND (branch_id = $3 OR branch_id IS NULL) AND status = 'ACTIVE'`,
        [data.patient_id, scope.tenantId, room.branch_id],
      );
      if (patients.length === 0) {
        throw new ValidationError('Please select an active patient of this branch.');
      }

      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO bed_bookings (tenant_id, branch_id, patient_id, room_id, bed_id, admission_date, remarks)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [
          scope.tenantId,
          room.branch_id,
          data.patient_id,
          room.id,
          bed.id,
          data.admission_date,
          data.remarks,
        ],
      );
      await client.query(`UPDATE beds SET status = 'Occupied', updated_at = NOW() WHERE id = $1`, [
        bed.id,
      ]);
      return rows[0]!.id;
    });
    return getBooking(scope, id);
  },

  async updateBooking(scope: WardScope, id: string, data: UpdateBookingInput) {
    await withTransaction(async (client) => {
      await lockActiveBooking(client, scope, id, 'edited');
      await client.query(
        `UPDATE bed_bookings SET admission_date = $3, remarks = $4, updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [id, scope.tenantId, data.admission_date, data.remarks],
      );
    });
    return getBooking(scope, id);
  },

  async dischargeBooking(scope: WardScope, id: string) {
    await withTransaction(async (client) => {
      const booking = await lockActiveBooking(client, scope, id, 'discharged');
      if (booking.admission_date.getTime() > Date.now()) {
        throw new ConflictError(
          'The admission date is in the future. Cancel the booking or correct the admission date first.',
        );
      }
      // GREATEST covers a small clock difference between this server and the database.
      await client.query(
        `UPDATE bed_bookings
            SET booking_status = 'Discharged', discharge_date = GREATEST(NOW(), admission_date), updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [id, scope.tenantId],
      );
      await releaseBed(client, booking.bed_id);
    });
    return getBooking(scope, id);
  },

  async cancelBooking(scope: WardScope, id: string) {
    await withTransaction(async (client) => {
      const booking = await lockActiveBooking(client, scope, id, 'cancelled');
      await client.query(
        `UPDATE bed_bookings SET booking_status = 'Cancelled', updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [id, scope.tenantId],
      );
      await releaseBed(client, booking.bed_id);
    });
    return getBooking(scope, id);
  },
};
