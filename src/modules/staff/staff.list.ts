import {
  countDistinct,
  countWhere,
  firstFilled,
  type PagedListSpec,
  STATUS_FACET,
  textSort,
} from '@/shared/index.js';

/** The shift a staff member works today, as the Staff table names it. */
export interface StaffShiftToday {
  staff_id: string;
  status: string;
  label: string;
}

/** Working days the way the table writes them, so they can be searched. */
const WORK_DAYS = `CASE REPLACE(COALESCE(NULLIF(s.work_days, ''), 'Mon,Tue,Wed,Thu,Fri'), ' ', '')
    WHEN 'Mon,Tue,Wed,Thu,Fri' THEN 'Mon - Fri (Weekdays)'
    WHEN 'Mon,Tue,Wed,Thu,Fri,Sat' THEN 'Mon - Sat'
    WHEN 'Mon,Tue,Wed,Thu,Fri,Sat,Sun' THEN 'Mon - Sun (All Days)'
    WHEN 'Sat,Sun' THEN 'Sat - Sun (Weekend)'
    ELSE s.work_days END`;

const DOCUMENT_COUNT =
  "(CASE WHEN jsonb_typeof(r.documents) = 'array' THEN jsonb_array_length(r.documents) ELSE 0 END)";

/**
 * The Staff table. `shifts` holds today's shift of everyone, or null when the caller may not
 * see shift assignments: the list then has no shift filter, search or figures.
 */
export function staffListSpec(shifts: StaffShiftToday[] | null): PagedListSpec {
  return {
    base: `
      SELECT s.*, h.name AS hospital_name, b.name AS branch_name, ${WORK_DAYS} AS _work_days,
             t.status AS _shift_status, t.label AS _shift
        FROM hospital_staff s
        LEFT JOIN hospitals h ON s.hospital_id = h.id
        LEFT JOIN hospital_branches b ON s.branch_id = b.id
        LEFT JOIN (
          SELECT DISTINCT ON (staff_id) staff_id, status, label
            FROM jsonb_to_recordset($1::jsonb) AS x(staff_id text, status text, label text)
        ) t ON t.staff_id = s.id::text`,
    params: [JSON.stringify(shifts ?? [])],
    search: [
      'r.name',
      'r.phone',
      'r.email',
      'r.staff_code',
      'r.role',
      'r.hospital_name',
      'r.branch_name',
      'r._shift',
      'r.address',
      'r.address_line_1',
      'r.city',
      'r.state',
      'r.pincode',
      'r._work_days',
    ],
    facets: {
      role: 'r.role',
      ...(shifts ? { shift: 'r._shift' } : {}),
      hospital: `COALESCE(${firstFilled('r.hospital_name')}, 'No hospital')`,
      branch: `COALESCE(${firstFilled('r.branch_name')}, 'No specific branch')`,
      status: STATUS_FACET,
    },
    sorts: {
      staff: textSort('r.name'),
      contact: textSort(firstFilled('r.phone', 'r.email')),
      role: textSort('r.role'),
      assignment: textSort('r.hospital_name'),
      status: STATUS_FACET,
      shift: textSort('r._shift'),
      documents: DOCUMENT_COUNT,
      joining: 'r.joining_date',
    },
    orderBy: 'r.created_at DESC',
    stats: {
      hospitals: countDistinct('r.hospital_name'),
      branches: countDistinct('COALESCE(r.branch_id::text, r.branch_name)'),
      withoutDocuments: countWhere(`${DOCUMENT_COUNT} = 0`),
      ...(shifts
        ? {
            onShift: countWhere("r._shift_status = 'ASSIGNED'"),
            weekOff: countWhere("r._shift_status = 'WEEK_OFF'"),
          }
        : {}),
    },
  };
}
