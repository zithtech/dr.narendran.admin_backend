import type {PoolClient} from 'pg';

import {pool} from '@/db/pool.js';
import {ConflictError, NotFoundError, ValidationError} from '@/http/errors.js';
import {lockBed} from '@/modules/beds/beds.service.js';
import {lockRoom} from '@/modules/rooms/rooms.service.js';
import type {WardScope} from '@/modules/rooms/wardAccess.js';
import {bookingListSpec} from '@/modules/rooms/wards.list.js';
import {withTransaction} from '@/shared/services/transaction.helper.js';

import type {
  AdmitInput,
  BookingFilters,
  BookingStatus,
  CreateBookingInput,
  DischargeInput,
  DischargeRequestInput,
  PatientsToAdmit,
  TransferInput,
  UpdateBookingInput,
} from './bed_bookings.schema.js';

interface LockedBooking {
  id: string;
  branch_id: string;
  patient_id: string;
  room_id: string | null;
  bed_id: string | null;
  admission_date: Date;
  booking_status: BookingStatus;
  discharge_planned_date: Date | null;
}

type EventType =
  | 'Requested'
  | 'Admitted'
  | 'Edited'
  | 'Transferred'
  | 'DischargeRequested'
  | 'DischargeRequestWithdrawn'
  | 'Discharged'
  | 'Cancelled';

/** Statuses of an admission that is still open: waiting, in a bed, or waiting for discharge. */
const OPEN = ['Requested', 'Active', 'DischargeRequested'] as const;
const IN_BED = ['Active', 'DischargeRequested'] as const;

const STATUS_TEXT: Record<BookingStatus, string> = {
  Requested: 'waiting for admission',
  Active: 'admitted',
  DischargeRequested: 'waiting for discharge',
  Discharged: 'discharged',
  Cancelled: 'cancelled',
};

const BOOKING_SELECT = `
  SELECT k.id, k.admission_number, k.branch_id, b.name AS branch_name, b.hospital_id, h.name AS hospital_name,
         k.patient_id, p.name AS patient_name, p.phone AS patient_phone, p.gender AS patient_gender,
         p.date_of_birth AS patient_date_of_birth, COALESCE(p.patient_code, p.patient_id) AS patient_code,
         r.ward_id, w.ward_name, w.ward_code,
         k.room_id, r.room_number, r.room_name, r.room_type, r.floor,
         k.bed_id, d.bed_number, d.bed_name, t.name AS bed_type,
         k.admission_date, k.admitted_at, k.admission_type, k.admission_reason,
         k.attending_doctor_id, doc.name AS attending_doctor_name, k.department,
         k.assigned_nurse_id, nurse.name AS assigned_nurse_name, nurse.role AS assigned_nurse_role,
         nurse.phone AS assigned_nurse_phone,
         k.discharge_requested_at, k.discharge_planned_date, k.discharge_reason, k.discharge_requested_by_name,
         k.discharge_date, k.discharge_notes, k.cancel_reason, k.cancelled_at, k.cancelled_by_name,
         k.created_by_name, k.booking_status, k.remarks, k.created_at, k.updated_at
    FROM bed_bookings k
    JOIN hospital_branches b ON b.id = k.branch_id
    LEFT JOIN hospitals h ON h.id = b.hospital_id
    JOIN patients p ON p.id = k.patient_id
    LEFT JOIN rooms r ON r.id = k.room_id
    LEFT JOIN wards w ON w.id = r.ward_id
    LEFT JOIN beds d ON d.id = k.bed_id
    LEFT JOIN bed_types t ON t.id = d.bed_type_id
    LEFT JOIN doctors doc ON doc.id = k.attending_doctor_id
    LEFT JOIN hospital_staff nurse ON nurse.id = k.assigned_nurse_id
   WHERE k.tenant_id = $1
     AND ($2::uuid IS NULL OR k.branch_id = $2)
     AND ($3::uuid IS NULL OR k.id = $3)
     AND ($4::uuid IS NULL OR k.branch_id = $4)
     AND ($5::uuid IS NULL OR k.patient_id = $5)
     AND ($6::uuid IS NULL OR k.room_id = $6)
     AND ($7::uuid IS NULL OR k.bed_id = $7)
     AND ($8::text IS NULL OR k.booking_status = $8)
     AND ($9::text IS NULL OR STRPOS(LOWER(CONCAT_WS(' ', k.admission_number, p.name, p.phone, p.patient_code, p.patient_id,
                                                     w.ward_name, r.room_number, r.room_name, d.bed_number,
                                                     doc.name, nurse.name)), LOWER($9)) > 0)
     AND ($10::uuid IS NULL OR r.ward_id = $10)
   ORDER BY k.created_at DESC`;

const historyEvents = (patients: boolean) => `
  SELECT e.id, e.event_type, e.reason, e.performed_by_name, e.occurred_at,${
    patients
      ? `
         e.from_patient_id, fp.name AS from_patient_name, COALESCE(fp.patient_code, fp.patient_id) AS from_patient_code,
         e.to_patient_id, tp.name AS to_patient_name, COALESCE(tp.patient_code, tp.patient_id) AS to_patient_code,`
      : ''
  }
         fb.bed_number AS from_bed_number, fr.room_number AS from_room_number, fw.ward_name AS from_ward_name,
         tb.bed_number AS to_bed_number, tr.room_number AS to_room_number, tw.ward_name AS to_ward_name
    FROM bed_booking_events e
    LEFT JOIN beds fb ON fb.id = e.from_bed_id
    LEFT JOIN rooms fr ON fr.id = fb.room_id
    LEFT JOIN wards fw ON fw.id = fr.ward_id
    LEFT JOIN beds tb ON tb.id = e.to_bed_id
    LEFT JOIN rooms tr ON tr.id = tb.room_id
    LEFT JOIN wards tw ON tw.id = tr.ward_id${
      patients
        ? `
    LEFT JOIN patients fp ON fp.id = e.from_patient_id
    LEFT JOIN patients tp ON tp.id = e.to_patient_id`
        : ''
    }
   WHERE e.booking_id = $1 AND e.tenant_id = $2
   ORDER BY e.occurred_at, e.id`;

/** For the patient portal: no other patient's details, even on a corrected admission. */
const HISTORY_EVENTS = historyEvents(false);
/** For staff: also which patient a corrected admission was moved from and to. */
const STAFF_HISTORY_EVENTS = historyEvents(true);

const HISTORY_ASSIGNMENTS = `
  SELECT a.id, a.started_at, a.ended_at, a.end_reason, a.transfer_reason, a.created_by_name, a.ended_by_name,
         d.bed_number, r.room_number, w.ward_name
    FROM bed_assignments a
    JOIN beds d ON d.id = a.bed_id
    JOIN rooms r ON r.id = a.room_id
    LEFT JOIN wards w ON w.id = r.ward_id
   WHERE a.booking_id = $1 AND a.tenant_id = $2
   ORDER BY a.started_at, a.created_at`;

async function getBooking(scope: WardScope, id: string) {
  const {rows} = await pool.query(BOOKING_SELECT, [
    scope.tenantId,
    scope.branchId,
    id,
    null,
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

/** The booking, locked until the transaction ends; it must be in one of the given statuses. */
async function lockBooking(
  client: PoolClient,
  scope: WardScope,
  id: string,
  allowed: readonly BookingStatus[],
  action: string,
): Promise<LockedBooking> {
  const {rows} = await client.query<LockedBooking>(
    `SELECT id, branch_id, patient_id, room_id, bed_id, admission_date, booking_status, discharge_planned_date
       FROM bed_bookings
      WHERE id = $1 AND tenant_id = $2 AND ($3::uuid IS NULL OR branch_id = $3)
      FOR UPDATE`,
    [id, scope.tenantId, scope.branchId],
  );
  const booking = rows[0];
  if (!booking) throw new NotFoundError('Booking');
  if (!allowed.includes(booking.booking_status)) {
    throw new ConflictError(
      `This patient is ${STATUS_TEXT[booking.booking_status]}, so the booking cannot be ${action}.`,
    );
  }
  return booking;
}

/**
 * Locks the room and bed (room first, as everywhere) and checks that a new patient
 * can go in the bed: it is in the branch, it and its room and ward are active, and
 * nobody is in it. The open-assignment unique index backs this up if two requests
 * still race past it.
 */
async function lockFreeBed(
  client: PoolClient,
  scope: WardScope,
  branchId: string,
  roomId: string,
  bedId: string,
) {
  const room = await lockRoom(client, scope, roomId);
  const bed = await lockBed(client, scope, bedId);
  if (room.branch_id !== branchId) {
    throw new ValidationError(
      'The selected room does not belong to the selected branch.',
    );
  }
  if (bed.room_id !== room.id) {
    throw new ValidationError(
      'The selected bed does not belong to the selected room.',
    );
  }
  if (room.ward_status === 'Inactive') {
    throw new ConflictError(
      'The ward of this room is inactive, so its beds cannot be booked.',
    );
  }
  if (room.status !== 'Active') {
    throw new ConflictError(
      'This room is inactive, so its beds cannot be booked.',
    );
  }
  if (bed.status !== 'Active') {
    throw new ConflictError('This bed is inactive. Please select another bed.');
  }
  if (bed.occupied) {
    throw new ConflictError('This bed is occupied. Please select another bed.');
  }
  return {room, bed};
}

/**
 * The tenant's next admission number for this year: ADM-2026-00001, ADM-2026-00002, …
 * The lock holds until the transaction ends, so two admissions created at the same
 * moment never take the same number.
 */
async function nextAdmissionNumber(
  client: PoolClient,
  tenantId: string,
): Promise<string> {
  const prefix = `ADM-${new Date().getFullYear()}-`;
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    `bed_bookings.admission_number:${tenantId}`,
  ]);
  const {rows} = await client.query<{last: number | null}>(
    `SELECT MAX(SUBSTRING(admission_number FROM '[0-9]+$')::int) AS last
       FROM bed_bookings
      WHERE tenant_id = $1 AND admission_number LIKE $2`,
    [tenantId, `${prefix}%`],
  );
  return `${prefix}${String((rows[0]?.last ?? 0) + 1).padStart(5, '0')}`;
}

/** The branch must be an active branch this login may work in. */
async function assertBranch(
  client: PoolClient,
  scope: WardScope,
  branchId: string,
) {
  const {rows} = await client.query(
    `SELECT 1 FROM hospital_branches
      WHERE id = $1 AND tenant_id = $2 AND ($3::uuid IS NULL OR id = $3) AND status = 'ACTIVE'`,
    [branchId, scope.tenantId, scope.branchId],
  );
  if (rows.length === 0)
    throw new ValidationError('Please select an active branch.');
}

/** An active patient of the branch, with no other open admission. */
async function assertPatient(
  client: PoolClient,
  scope: WardScope,
  patientId: string,
  branchId: string,
) {
  const {rows} = await client.query<{same_hospital: boolean}>(
    `SELECT (p.hospital_id IS NULL OR p.hospital_id = b.hospital_id) AS same_hospital
       FROM patients p JOIN hospital_branches b ON b.id = $3
      WHERE p.id = $1 AND p.tenant_id = $2 AND (p.branch_id = $3 OR p.branch_id IS NULL)
        AND p.status = 'ACTIVE'`,
    [patientId, scope.tenantId, branchId],
  );
  if (rows.length === 0)
    throw new ValidationError(
      'Please select an active patient of this branch.',
    );
  if (rows[0]!.same_hospital === false) {
    throw new ValidationError(
      'This patient is registered with another hospital.',
    );
  }

  const {rows: open} = await client.query<{booking_status: BookingStatus}>(
    `SELECT booking_status FROM bed_bookings
      WHERE tenant_id = $1 AND patient_id = $2 AND booking_status = ANY($3::text[]) LIMIT 1`,
    [scope.tenantId, patientId, OPEN],
  );
  if (open[0]) {
    throw new ConflictError(
      `This patient is already ${STATUS_TEXT[open[0].booking_status]}. Open their admission instead.`,
    );
  }
}

/** The attending doctor, when given, must be an active doctor of the branch. */
async function assertDoctor(
  client: PoolClient,
  scope: WardScope,
  doctorId: string | null,
  branchId: string,
) {
  if (!doctorId) return;
  const {rows} = await client.query(
    `SELECT 1 FROM doctors
      WHERE id = $1 AND tenant_id = $2 AND (branch_id = $3 OR branch_id IS NULL)
        AND COALESCE(is_active, TRUE) AND UPPER(COALESCE(status, 'ACTIVE')) = 'ACTIVE'`,
    [doctorId, scope.tenantId, branchId],
  );
  if (rows.length === 0)
    throw new ValidationError('Please select an active doctor of this branch.');
}

/** Staff Management records whose role is a nurse (Senior Nurse, Junior Nurse, …). */
const NURSE_ROLE = `LOWER(s.role) LIKE '%nurse%'`;

/**
 * A nurse who can work in branch b: one of the branch, or one of no branch but of the
 * branch's hospital. hospital_staff has no tenant_id, so the branch (b, of the tenant)
 * is what keeps nurses of other hospitals and tenants out.
 */
const NURSE_OF_BRANCH = `${NURSE_ROLE} AND UPPER(COALESCE(s.status, 'ACTIVE')) = 'ACTIVE'
  AND (s.branch_id = b.id OR (s.branch_id IS NULL AND s.hospital_id = b.hospital_id))`;

async function assertNurse(
  client: PoolClient,
  scope: WardScope,
  nurseId: string | null | undefined,
  branchId: string,
) {
  if (!nurseId) return;
  const {rows} = await client.query(
    `SELECT 1 FROM hospital_staff s
       JOIN hospital_branches b ON b.id = $2 AND b.tenant_id = $3
      WHERE s.id = $1 AND ${NURSE_OF_BRANCH}`,
    [nurseId, branchId, scope.tenantId],
  );
  if (rows.length === 0)
    throw new ValidationError('Please select an active nurse of this branch.');
}

async function addEvent(
  client: PoolClient,
  scope: WardScope,
  booking: {id: string; branch_id: string},
  type: EventType,
  details: {
    from?: string | null;
    to?: string | null;
    reason?: string | null;
    /** A patient correction: the patient the admission was recorded for, and the right one. */
    patient?: {from: string; to: string} | undefined;
  } = {},
) {
  await client.query(
    `INSERT INTO bed_booking_events
       (tenant_id, branch_id, booking_id, event_type, from_bed_id, to_bed_id, reason, performed_by, performed_by_name,
        from_patient_id, to_patient_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      scope.tenantId,
      booking.branch_id,
      booking.id,
      type,
      details.from ?? null,
      details.to ?? null,
      details.reason ?? null,
      scope.userId ?? null,
      scope.userName ?? null,
      details.patient?.from ?? null,
      details.patient?.to ?? null,
    ],
  );
}

async function openAssignment(
  client: PoolClient,
  scope: WardScope,
  booking: {id: string; branch_id: string},
  bed: {room_id: string; id: string},
  startedAt: string | null,
  transferReason: string | null = null,
) {
  await client.query(
    `INSERT INTO bed_assignments
       (tenant_id, branch_id, booking_id, room_id, bed_id, started_at, transfer_reason, created_by, created_by_name)
     VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, NOW()), $7, $8, $9)`,
    [
      scope.tenantId,
      booking.branch_id,
      booking.id,
      bed.room_id,
      bed.id,
      startedAt,
      transferReason,
      scope.userId ?? null,
      scope.userName ?? null,
    ],
  );
}

/** Ends the booking's bed assignment, which frees the bed. */
async function closeAssignment(
  client: PoolClient,
  scope: WardScope,
  bookingId: string,
  reason: 'Transfer' | 'Discharge' | 'Cancel',
) {
  await client.query(
    `UPDATE bed_assignments
        SET ended_at = GREATEST(NOW(), started_at), end_reason = $2, ended_by_name = $3
      WHERE booking_id = $1 AND ended_at IS NULL`,
    [bookingId, reason, scope.userName ?? null],
  );
}

function assertAdmittedAlready(booking: LockedBooking, action: string) {
  if (booking.admission_date.getTime() > Date.now()) {
    throw new ConflictError(
      `The admission date is in the future, so the patient cannot be ${action} yet. Correct the admission date first.`,
    );
  }
}

export const bedBookingsService = {
  getBooking,

  /** Every row of the scope, for the paged table. */
  listSpec(scope: WardScope) {
    return bookingListSpec(BOOKING_SELECT, [scope.tenantId, scope.branchId, null, null, null, null, null, null, null, null]);
  },

  async listBookings(scope: WardScope, filters: BookingFilters) {
    const {rows} = await pool.query(BOOKING_SELECT, [
      scope.tenantId,
      scope.branchId,
      null,
      filters.branch_id ?? null,
      filters.patient_id ?? null,
      filters.room_id ?? null,
      filters.bed_id ?? null,
      filters.booking_status ?? null,
      filters.search ?? null,
      filters.ward_id ?? null,
    ]);
    return rows;
  },

  /**
   * Active patients with no open admission: of the hospital (its own patients, those of
   * its branches, and those of no hospital yet), or of the branch (or of no branch yet).
   */
  async listPatients(scope: WardScope, query: PatientsToAdmit) {
    const {rows} = await pool.query(
      `SELECT p.id, p.name, p.phone, p.gender, p.date_of_birth, p.email, p.blood_group,
              COALESCE(p.patient_code, p.patient_id) AS patient_code,
              p.branch_id, pb.name AS branch_name,
              COALESCE(p.hospital_id, pb.hospital_id) AS hospital_id
         FROM patients p
         LEFT JOIN hospital_branches pb ON pb.id = p.branch_id
        WHERE p.tenant_id = $1
          AND ($2::uuid IS NULL OR p.branch_id = $2 OR p.branch_id IS NULL)
          AND ($3::uuid IS NULL OR p.branch_id = $3 OR p.branch_id IS NULL)
          AND ($4::uuid IS NULL OR COALESCE(p.hospital_id, pb.hospital_id, $4) = $4)
          AND p.status = 'ACTIVE'
          AND NOT EXISTS (
            SELECT 1 FROM bed_bookings k
             WHERE k.patient_id = p.id AND k.booking_status = ANY($5::text[])
          )
        ORDER BY p.name`,
      [
        scope.tenantId,
        scope.branchId,
        query.branch_id ?? null,
        query.hospital_id ?? null,
        OPEN,
      ],
    );
    return rows;
  },

  /** Active doctors of the branch (or of no branch), for the attending doctor. */
  async listDoctors(scope: WardScope, branchId: string) {
    const {rows} = await pool.query(
      `SELECT d.id, d.name, COALESCE(NULLIF(d.specialization, ''), s.name) AS specialization
         FROM doctors d
         LEFT JOIN specialties s ON s.id = d.specialty_id
        WHERE d.tenant_id = $1
          AND ($2::uuid IS NULL OR $2::uuid = $3::uuid)
          AND (d.branch_id = $3 OR d.branch_id IS NULL)
          AND COALESCE(d.is_active, TRUE) AND UPPER(COALESCE(d.status, 'ACTIVE')) = 'ACTIVE'
        ORDER BY d.name`,
      [scope.tenantId, scope.branchId, branchId],
    );
    return rows;
  },

  /** Active nurses from Staff Management who can be assigned to an admission in the branch. */
  async listNurses(scope: WardScope, branchId: string) {
    const {rows} = await pool.query(
      `SELECT s.id, s.name, s.role, s.phone, s.staff_code
         FROM hospital_staff s
         JOIN hospital_branches b ON b.id = $2 AND b.tenant_id = $3
        WHERE ${NURSE_OF_BRANCH}
          AND ($1::uuid IS NULL OR $1::uuid = $2::uuid)
        ORDER BY s.name`,
      [scope.branchId, branchId, scope.tenantId],
    );
    return rows;
  },

  /** Admits a patient into a bed now, or adds them to the To Admit list. */
  async createBooking(scope: WardScope, data: CreateBookingInput) {
    const id = await withTransaction(async client => {
      const place =
        data.mode === 'admit'
          ? await lockFreeBed(
              client,
              scope,
              data.branch_id,
              data.room_id,
              data.bed_id,
            )
          : null;
      const branchId = place?.room.branch_id ?? data.branch_id;
      // Also for a chosen bed: an inactive branch can be open on screen for its last patients.
      await assertBranch(client, scope, branchId);
      await assertPatient(client, scope, data.patient_id, branchId);
      await assertDoctor(client, scope, data.attending_doctor_id, branchId);
      await assertNurse(client, scope, data.assigned_nurse_id, branchId);
      const admissionNumber = await nextAdmissionNumber(client, scope.tenantId);

      const {rows} = await client.query<{id: string}>(
        `INSERT INTO bed_bookings
           (tenant_id, admission_number, branch_id, patient_id, room_id, bed_id, admission_date, admitted_at, booking_status,
            admission_type, admission_reason, attending_doctor_id, department, remarks, created_by, created_by_name,
            discharge_planned_date, assigned_nurse_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) RETURNING id`,
        [
          scope.tenantId,
          admissionNumber,
          branchId,
          data.patient_id,
          place?.room.id ?? null,
          place?.bed.id ?? null,
          data.admission_date,
          place ? data.admission_date : null,
          place ? 'Active' : 'Requested',
          data.admission_type,
          data.admission_reason,
          data.attending_doctor_id,
          data.department,
          data.remarks,
          scope.userId ?? null,
          scope.userName ?? null,
          data.discharge_planned_date ?? null,
          data.assigned_nurse_id ?? null,
        ],
      );
      const booking = {id: rows[0]!.id, branch_id: branchId};
      if (place) {
        await openAssignment(
          client,
          scope,
          booking,
          place.bed,
          data.admission_date,
        );
        await addEvent(client, scope, booking, 'Admitted', {
          to: place.bed.id,
          reason: data.admission_reason,
        });
      } else {
        await addEvent(client, scope, booking, 'Requested', {
          reason: data.admission_reason,
        });
      }
      return booking.id;
    });
    return getBooking(scope, id);
  },

  /**
   * Corrects an open admission: its details, the patient, and the bed. A waiting patient
   * given a bed is admitted; an admitted patient's recorded bed is replaced, keeping the
   * stay's start (a physical move is a transfer).
   */
  async updateBooking(scope: WardScope, id: string, data: UpdateBookingInput) {
    await withTransaction(async client => {
      const booking = await lockBooking(client, scope, id, OPEN, 'edited');
      await assertDoctor(
        client,
        scope,
        data.attending_doctor_id,
        booking.branch_id,
      );
      await assertNurse(client, scope, data.assigned_nurse_id, booking.branch_id);
      const waiting = booking.booking_status === 'Requested';
      const newDate = new Date(data.admission_date);
      // Left out, the expected discharge stays as it is (older clients do not send it).
      const plannedDischarge =
        data.discharge_planned_date === undefined
          ? booking.discharge_planned_date
          : data.discharge_planned_date &&
            new Date(data.discharge_planned_date);
      if (
        !plannedDischarge &&
        booking.booking_status === 'DischargeRequested'
      ) {
        throw new ValidationError('Please enter the planned discharge date.');
      }
      if (plannedDischarge && newDate > plannedDischarge) {
        throw new ValidationError(
          'The To date cannot be earlier than the From date.',
        );
      }

      const patientChanged =
        data.patient_id !== undefined && data.patient_id !== booking.patient_id;
      if (patientChanged) {
        await assertPatient(client, scope, data.patient_id!, booking.branch_id);
        await client.query(
          'UPDATE bed_bookings SET patient_id = $3 WHERE id = $1 AND tenant_id = $2',
          [id, scope.tenantId, data.patient_id],
        );
      }

      const bedChanged =
        data.bed_id !== undefined && data.bed_id !== booking.bed_id;
      if (bedChanged && !waiting && !data.bed_change_reason) {
        throw new ValidationError('Please give the reason for the bed change.');
      }
      const place = bedChanged
        ? await lockFreeBed(
            client,
            scope,
            booking.branch_id,
            data.room_id!,
            data.bed_id!,
          )
        : null;

      if (waiting && place) {
        // Admitted straight from the edit form.
        await client.query(
          `UPDATE bed_bookings SET booking_status = 'Active', room_id = $3, bed_id = $4
            WHERE id = $1 AND tenant_id = $2`,
          [id, scope.tenantId, place.bed.room_id, place.bed.id],
        );
        await openAssignment(
          client,
          scope,
          booking,
          place.bed,
          data.admission_date,
        );
        await addEvent(client, scope, booking, 'Admitted', {to: place.bed.id});
      } else if (place) {
        // The wrong bed was recorded: the open stay moves to the right one, same start.
        await client.query(
          `UPDATE bed_assignments SET room_id = $2, bed_id = $3
            WHERE booking_id = $1 AND ended_at IS NULL`,
          [id, place.bed.room_id, place.bed.id],
        );
        await client.query(
          'UPDATE bed_bookings SET room_id = $3, bed_id = $4 WHERE id = $1 AND tenant_id = $2',
          [id, scope.tenantId, place.bed.room_id, place.bed.id],
        );
      }

      const admitted = !waiting || place !== null;

      if (!waiting) {
        // The admission date starts the first bed assignment, so it must stay before
        // the first transfer and the planned discharge.
        const {rows} = await client.query<{id: string; ended_at: Date | null}>(
          `SELECT id, ended_at FROM bed_assignments WHERE booking_id = $1
            ORDER BY started_at, created_at LIMIT 1`,
          [id],
        );
        const first = rows[0];
        if (first?.ended_at && newDate > first.ended_at) {
          throw new ValidationError(
            'The admission date must be before the first bed transfer.',
          );
        }
        if (first) {
          await client.query(
            'UPDATE bed_assignments SET started_at = $2 WHERE id = $1',
            [first.id, data.admission_date],
          );
        }
      }

      await client.query(
        `UPDATE bed_bookings
            SET admission_date = $3, admitted_at = CASE WHEN $4::boolean THEN $3::timestamptz END,
                admission_type = $5, admission_reason = $6, attending_doctor_id = $7, department = $8,
                remarks = $9, discharge_planned_date = $10,
                assigned_nurse_id = CASE WHEN $11::boolean THEN assigned_nurse_id ELSE $12::uuid END,
                updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [
          id,
          scope.tenantId,
          data.admission_date,
          admitted,
          data.admission_type,
          data.admission_reason,
          data.attending_doctor_id,
          data.department,
          data.remarks,
          plannedDischarge ?? null,
          data.assigned_nurse_id === undefined,
          data.assigned_nurse_id ?? null,
        ],
      );
      const corrections = [
        patientChanged && 'Patient corrected',
        place && !waiting && `Bed corrected: ${data.bed_change_reason}`,
      ].filter(Boolean);
      await addEvent(client, scope, booking, 'Edited', {
        ...(place && !waiting ? {from: booking.bed_id, to: place.bed.id} : {}),
        reason: corrections.length ? corrections.join('. ') : null,
        patient: patientChanged
          ? {from: booking.patient_id, to: data.patient_id!}
          : undefined,
      });
    });
    return getBooking(scope, id);
  },

  /** Puts a patient from the To Admit list in a bed. */
  async admitBooking(scope: WardScope, id: string, data: AdmitInput) {
    await withTransaction(async client => {
      const booking = await lockBooking(
        client,
        scope,
        id,
        ['Requested'],
        'admitted',
      );
      if (
        booking.discharge_planned_date &&
        new Date(data.admission_date) > booking.discharge_planned_date
      ) {
        throw new ValidationError(
          'The admission date cannot be after the expected discharge date. Change the expected discharge in Edit first, or pick an earlier admission date.',
        );
      }
      const {bed} = await lockFreeBed(
        client,
        scope,
        booking.branch_id,
        data.room_id,
        data.bed_id,
      );
      await client.query(
        `UPDATE bed_bookings
            SET booking_status = 'Active', room_id = $3, bed_id = $4, admission_date = $5,
                admitted_at = $5, updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [id, scope.tenantId, bed.room_id, bed.id, data.admission_date],
      );
      await openAssignment(client, scope, booking, bed, data.admission_date);
      await addEvent(client, scope, booking, 'Admitted', {to: bed.id});
    });
    return getBooking(scope, id);
  },

  /** Moves an admitted patient to another bed of the branch; the admission stays the same. */
  async transferBooking(scope: WardScope, id: string, data: TransferInput) {
    await withTransaction(async client => {
      const booking = await lockBooking(
        client,
        scope,
        id,
        IN_BED,
        'transferred',
      );
      if (data.bed_id === booking.bed_id) {
        throw new ValidationError(
          'The patient is already in this bed. Please select another bed.',
        );
      }
      assertAdmittedAlready(booking, 'transferred');
      const {bed} = await lockFreeBed(
        client,
        scope,
        booking.branch_id,
        data.room_id,
        data.bed_id,
      );

      await closeAssignment(client, scope, id, 'Transfer');
      await openAssignment(client, scope, booking, bed, null, data.reason);
      await client.query(
        `UPDATE bed_bookings SET room_id = $3, bed_id = $4, updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [id, scope.tenantId, bed.room_id, bed.id],
      );
      await addEvent(client, scope, booking, 'Transferred', {
        from: booking.bed_id,
        to: bed.id,
        reason: data.reason,
      });
    });
    return getBooking(scope, id);
  },

  /** Starts the discharge. The patient keeps the bed until the discharge is completed. */
  async requestDischarge(
    scope: WardScope,
    id: string,
    data: DischargeRequestInput,
  ) {
    await withTransaction(async client => {
      const booking = await lockBooking(
        client,
        scope,
        id,
        ['Active'],
        'sent for discharge',
      );
      if (new Date(data.planned_date) < booking.admission_date) {
        throw new ValidationError(
          'The planned discharge date must be after the admission date.',
        );
      }
      await client.query(
        `UPDATE bed_bookings
            SET booking_status = 'DischargeRequested', discharge_requested_at = NOW(),
                discharge_planned_date = $3, discharge_reason = $4, discharge_requested_by_name = $5,
                updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [
          id,
          scope.tenantId,
          data.planned_date,
          data.reason,
          scope.userName ?? null,
        ],
      );
      await addEvent(client, scope, booking, 'DischargeRequested', {
        reason: data.reason,
      });
    });
    return getBooking(scope, id);
  },

  /** Takes the patient back off the To Discharge list. */
  async withdrawDischargeRequest(scope: WardScope, id: string) {
    await withTransaction(async client => {
      const booking = await lockBooking(
        client,
        scope,
        id,
        ['DischargeRequested'],
        'taken off the discharge list',
      );
      await client.query(
        `UPDATE bed_bookings
            SET booking_status = 'Active', discharge_requested_at = NULL, discharge_planned_date = NULL,
                discharge_reason = NULL, discharge_requested_by_name = NULL, updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [id, scope.tenantId],
      );
      await addEvent(client, scope, booking, 'DischargeRequestWithdrawn');
    });
    return getBooking(scope, id);
  },

  /** Completes a requested discharge and frees the bed. */
  async dischargeBooking(scope: WardScope, id: string, data: DischargeInput) {
    await withTransaction(async client => {
      const booking = await lockBooking(
        client,
        scope,
        id,
        IN_BED,
        'discharged',
      );
      if (booking.booking_status !== 'DischargeRequested') {
        throw new ConflictError(
          'Request the discharge first; the patient then appears in To Discharge.',
        );
      }
      assertAdmittedAlready(booking, 'discharged');
      // GREATEST covers a small clock difference between this server and the database.
      await client.query(
        `UPDATE bed_bookings
            SET booking_status = 'Discharged', discharge_date = GREATEST(NOW(), admission_date),
                discharge_notes = $3, updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [id, scope.tenantId, data.notes],
      );
      await closeAssignment(client, scope, id, 'Discharge');
      await addEvent(client, scope, booking, 'Discharged', {
        from: booking.bed_id,
        reason: data.notes,
      });
    });
    return getBooking(scope, id);
  },

  /** Cancels an admission request that has no bed yet. */
  async cancelBooking(scope: WardScope, id: string, reason: string) {
    await withTransaction(async client => {
      const booking = await lockBooking(client, scope, id, OPEN, 'cancelled');
      if (booking.booking_status !== 'Requested') {
        throw new ConflictError(
          'This patient is already admitted. Discharge them, or use "Cancel admission" if they were admitted by mistake.',
        );
      }
      await client.query(
        `UPDATE bed_bookings
            SET booking_status = 'Cancelled', cancel_reason = $3, cancelled_at = NOW(),
                cancelled_by_name = $4, updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [id, scope.tenantId, reason, scope.userName ?? null],
      );
      await addEvent(client, scope, booking, 'Cancelled', {reason});
    });
    return getBooking(scope, id);
  },

  /** Undoes an admission entered by mistake: the admission is cancelled and the bed freed. */
  async cancelAdmission(scope: WardScope, id: string, reason: string) {
    await withTransaction(async client => {
      const booking = await lockBooking(client, scope, id, IN_BED, 'cancelled');
      await client.query(
        `UPDATE bed_bookings
            SET booking_status = 'Cancelled', cancel_reason = $3, cancelled_at = NOW(),
                cancelled_by_name = $4, discharge_requested_at = NULL, discharge_planned_date = NULL,
                discharge_reason = NULL, discharge_requested_by_name = NULL, updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [id, scope.tenantId, reason, scope.userName ?? null],
      );
      await closeAssignment(client, scope, id, 'Cancel');
      await addEvent(client, scope, booking, 'Cancelled', {
        from: booking.bed_id,
        reason,
      });
    });
    return getBooking(scope, id);
  },

  /** What happened to the admission, and which beds it held. */
  /**
   * Every admission of one patient, newest first, each with its history: the bed stays
   * and the events (admitted, transferred, discharge requested, discharged...). Used by the
   * patient portal, which passes only the signed-in patient's own record.
   */
  async listPatientAdmissions(tenantId: string, patientId: string) {
    const {rows} = await pool.query(BOOKING_SELECT, [
      tenantId,
      null,
      null,
      null,
      patientId,
      null,
      null,
      null,
      null,
      null,
    ]);
    return Promise.all(
      rows.map(async (booking: {id: string}) => {
        const [events, assignments] = await Promise.all([
          pool.query(HISTORY_EVENTS, [booking.id, tenantId]),
          pool.query(HISTORY_ASSIGNMENTS, [booking.id, tenantId]),
        ]);
        return {...booking, events: events.rows, assignments: assignments.rows};
      }),
    );
  },

  async getHistory(scope: WardScope, id: string) {
    await getBooking(scope, id);
    const [events, assignments] = await Promise.all([
      pool.query(STAFF_HISTORY_EVENTS, [id, scope.tenantId]),
      pool.query(HISTORY_ASSIGNMENTS, [id, scope.tenantId]),
    ]);
    return {events: events.rows, assignments: assignments.rows};
  },
};
