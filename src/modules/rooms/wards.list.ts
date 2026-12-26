import { countWhere, type PagedListSpec, textSort } from '@/shared/index.js';

const ROOM_LABEL = `CASE WHEN COALESCE(r.room_name, '') = '' THEN r.room_number
  ELSE r.room_number || ' · ' || r.room_name END || ' (' || r.branch_name || ')'`;

/** The Rooms, Beds and Bed Bookings tables. `base` is each module's own query and scope. */
export const roomListSpec = (base: string, params: unknown[]): PagedListSpec => ({
  base,
  params,
  search: ['r.room_number', 'r.room_name', 'r.floor', 'r.hospital_name', 'r.branch_name'],
  facets: {
    hospital: 'r.hospital_name',
    branch: 'r.branch_name',
    room_type: 'r.room_type',
    status: 'r.status',
  },
  sorts: {
    room_number: textSort('r.room_number'),
    room_type: 'r.room_type',
    hospital_name: textSort('r.hospital_name'),
    branch_name: textSort('r.branch_name'),
    floor: "COALESCE(r.floor, '')",
    bed_count: 'r.bed_count',
    status: 'r.status',
  },
  orderBy: 'r.created_at DESC',
  monthFacet: null,
  stats: { beds: 'SUM(r.bed_count)' },
});

export const bedListSpec = (base: string, params: unknown[]): PagedListSpec => ({
  base,
  params,
  search: ['r.bed_number', 'r.room_number', 'r.room_name', 'r.branch_name'],
  facets: { room: ROOM_LABEL, status: 'r.status' },
  sorts: {
    bed_number: textSort('r.bed_number'),
    room_number: textSort('r.room_number'),
    branch_name: textSort('r.branch_name'),
    status: "ARRAY_POSITION(ARRAY['Active', 'Inactive'], r.status::text)",
  },
  orderBy: 'r.created_at DESC',
  monthFacet: null,
});

export const bookingListSpec = (base: string, params: unknown[]): PagedListSpec => ({
  base,
  params,
  search: [
    'r.patient_name',
    'r.patient_code',
    'r.patient_phone',
    'r.room_number',
    'r.room_name',
    'r.bed_number',
  ],
  facets: {
    patient: "CONCAT_WS(' · ', NULLIF(r.patient_name, ''), NULLIF(r.patient_code, ''))",
    room: ROOM_LABEL,
    bed: "r.bed_number || ' · Room ' || r.room_number || ' (' || r.branch_name || ')'",
    booking_status: 'r.booking_status',
  },
  date: 'r.admission_date',
  monthFacet: null,
  sorts: {
    patient_name: textSort('r.patient_name'),
    room_number: textSort('r.room_number'),
    bed_number: textSort('r.bed_number'),
    branch_name: textSort('r.branch_name'),
    admission_date: 'r.admission_date',
    discharge_date: 'r.discharge_date',
    booking_status:
      "ARRAY_POSITION(ARRAY['Requested', 'Active', 'DischargeRequested', 'Discharged', 'Cancelled'], r.booking_status::text)",
  },
  orderBy: 'r.created_at DESC',
  stats: { active: countWhere("r.booking_status = 'Active'") },
});
