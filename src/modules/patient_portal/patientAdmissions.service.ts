import {pool} from '@/db/pool.js';
import {bedBookingsService} from '@/modules/bed_bookings/bed_bookings.service.js';

/**
 * My Admission in the patient portal: the signed-in patient's admissions, read from the
 * same tables and queries as Bed Booking in the admin portal (bed_bookings,
 * bed_assignments, bed_booking_events). Staff-only details, such as remarks and who
 * performed each step, are left out.
 */

type Status =
  'Requested' | 'Active' | 'DischargeRequested' | 'Discharged' | 'Cancelled';

/** An admission that is still open: waiting for a bed, in a bed, or waiting for discharge. */
const OPEN: Status[] = ['Requested', 'Active', 'DischargeRequested'];

/** What a patient reads for each status. */
export const ADMISSION_STATUS_LABEL: Record<Status, string> = {
  Requested: 'Awaiting bed',
  Active: 'Admitted',
  DischargeRequested: 'Discharge scheduled',
  Discharged: 'Discharged',
  Cancelled: 'Cancelled',
};

interface BookingRow {
  id: string;
  /** Null only until the admission-number migration has numbered older admissions. */
  admission_number: string | null;
  booking_status: Status;
  patient_id: string;
  patient_name: string;
  patient_code: string | null;
  hospital_name: string | null;
  branch_name: string;
  ward_name: string | null;
  room_number: string | null;
  room_name: string | null;
  room_type: string | null;
  floor: string | null;
  bed_number: string | null;
  bed_name: string | null;
  bed_type: string | null;
  admission_date: Date;
  admitted_at: Date | null;
  admission_type: string | null;
  admission_reason: string | null;
  attending_doctor_name: string | null;
  assigned_nurse_name: string | null;
  assigned_nurse_role: string | null;
  department: string | null;
  discharge_requested_at: Date | null;
  discharge_planned_date: Date | null;
  discharge_reason: string | null;
  discharge_date: Date | null;
  cancel_reason: string | null;
  cancelled_at: Date | null;
  created_at: Date;
  events: {
    id: string;
    event_type: string;
    reason: string | null;
    occurred_at: Date;
    from_ward_name: string | null;
    from_room_number: string | null;
    from_bed_number: string | null;
    to_ward_name: string | null;
    to_room_number: string | null;
    to_bed_number: string | null;
  }[];
  assignments: {
    id: string;
    started_at: Date;
    ended_at: Date | null;
    end_reason: string | null;
    ward_name: string | null;
    room_number: string;
    bed_number: string;
  }[];
}

export interface PlaceView {
  ward: string | null;
  room: string | null;
  bed: string | null;
}

export interface PatientAdmission {
  id: string;
  /** A short reference for the admission, the same wherever it is shown. */
  admission_number: string;
  status: Status;
  status_label: string;
  patient_name: string;
  patient_code: string | null;
  hospital_name: string | null;
  branch_name: string;
  ward_name: string | null;
  room: string | null;
  room_type: string | null;
  floor: string | null;
  bed: string | null;
  bed_type: string | null;
  admission_date: Date;
  admitted_at: Date | null;
  admission_type: string | null;
  admission_reason: string | null;
  attending_doctor_name: string | null;
  /** The nurse assigned in Bed Booking: name and role only, no staff contact details. */
  assigned_nurse: {name: string; role: string | null} | null;
  department: string | null;
  discharge: {
    requested_at: Date | null;
    planned_date: Date | null;
    reason: string | null;
    discharged_at: Date | null;
  };
  cancelled: {at: Date | null; reason: string | null} | null;
  transfers: {
    id: string;
    at: Date;
    reason: string | null;
    from: PlaceView;
    to: PlaceView;
  }[];
  bed_stays: {
    id: string;
    started_at: Date;
    ended_at: Date | null;
    end_reason: string | null;
    ward: string | null;
    room: string;
    bed: string;
  }[];
}

export interface MyAdmissions {
  patient: {name: string; patient_code: string | null} | null;
  /** The open admission, if any. */
  current: PatientAdmission | null;
  /** Earlier admissions: discharged or cancelled, newest first. */
  history: PatientAdmission[];
}

/** Fallback for an admission not yet numbered; the stored admission_number comes first. */
export const admissionNumber = (id: string) =>
  `ADM-${id.replace(/-/g, '').slice(0, 8).toUpperCase()}`;

const label = (number: string | null, name: string | null) =>
  number ? (name ? `${number} · ${name}` : number) : null;

function toView(row: BookingRow): PatientAdmission {
  return {
    id: row.id,
    admission_number: row.admission_number ?? admissionNumber(row.id),
    status: row.booking_status,
    status_label: ADMISSION_STATUS_LABEL[row.booking_status],
    patient_name: row.patient_name,
    patient_code: row.patient_code,
    hospital_name: row.hospital_name,
    branch_name: row.branch_name,
    ward_name: row.ward_name,
    room: label(row.room_number, row.room_name),
    room_type: row.room_type,
    floor: row.floor,
    bed: label(row.bed_number, row.bed_name),
    bed_type: row.bed_type,
    admission_date: row.admission_date,
    admitted_at: row.admitted_at,
    admission_type: row.admission_type,
    admission_reason: row.admission_reason,
    attending_doctor_name: row.attending_doctor_name,
    assigned_nurse: row.assigned_nurse_name
      ? {name: row.assigned_nurse_name, role: row.assigned_nurse_role}
      : null,
    department: row.department,
    discharge: {
      requested_at: row.discharge_requested_at,
      planned_date: row.discharge_planned_date,
      reason: row.discharge_reason,
      discharged_at: row.discharge_date,
    },
    cancelled:
      row.booking_status === 'Cancelled'
        ? {at: row.cancelled_at, reason: row.cancel_reason}
        : null,
    transfers: row.events
      .filter(e => e.event_type === 'Transferred')
      .map(e => ({
        id: e.id,
        at: e.occurred_at,
        reason: e.reason,
        from: {
          ward: e.from_ward_name,
          room: e.from_room_number,
          bed: e.from_bed_number,
        },
        to: {
          ward: e.to_ward_name,
          room: e.to_room_number,
          bed: e.to_bed_number,
        },
      })),
    bed_stays: row.assignments.map(a => ({
      id: a.id,
      started_at: a.started_at,
      ended_at: a.ended_at,
      end_reason: a.end_reason,
      ward: a.ward_name,
      room: a.room_number,
      bed: a.bed_number,
    })),
  };
}

export const patientAdmissionsService = {
  /**
   * The admissions of the signed-in patient. The patient record is found from the login
   * alone (the account it is linked to); nothing from the request selects whose admissions
   * are read.
   */
  async getMyAdmissions(userId: string): Promise<MyAdmissions> {
    const {rows: patients} = await pool.query<{
      id: string;
      tenant_id: string;
      name: string;
      patient_code: string | null;
    }>(
      `SELECT id, tenant_id, name, COALESCE(patient_code, patient_id) AS patient_code
         FROM patients
        WHERE user_account_id = $1 OR id = $1
        ORDER BY (user_account_id = $1) DESC, created_at`,
      [userId],
    );
    if (patients.length === 0)
      return {patient: null, current: null, history: []};

    const lists = await Promise.all(
      patients.map(p =>
        bedBookingsService.listPatientAdmissions(p.tenant_id, p.id),
      ),
    );
    const admissions = (lists.flat() as BookingRow[])
      .map(toView)
      .sort((a, b) => b.admission_date.getTime() - a.admission_date.getTime());

    const current = admissions.find(a => OPEN.includes(a.status)) ?? null;
    return {
      patient: {
        name: patients[0]!.name,
        patient_code: patients[0]!.patient_code,
      },
      current,
      history: admissions.filter(a => a !== current),
    };
  },
};
