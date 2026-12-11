import type { PoolClient } from 'pg';

import { pool } from '@/db/pool.js';
import { ensureAttendanceTables } from '@/modules/attendance/attendance.repository.js';

import { normalizeAssignment, withTiming } from './shifts.resolver.js';
import type { AssignmentType, DirectoryUser, RotationPattern, Shift, ShiftAssignment } from './shifts.types.js';

// ----------------------------------------------------
// Shifts
// ----------------------------------------------------

const SHIFT_SELECT = `
  SELECT s.*, b.name AS branch_name,
    (SELECT COUNT(*)::int FROM user_shift_assignments a
      WHERE a.tenant_id = s.tenant_id AND a.status = 'ACTIVE'
        AND (a.shift_id = s.id OR a.rotation_pattern::text LIKE '%' || s.id::text || '%')) AS active_assignments
  FROM attendance_shifts s
  LEFT JOIN hospital_branches b ON b.id::text = s.branch_id
`;

function mapShift(row: Record<string, unknown>): Shift {
  return withTiming({
    ...(row as unknown as Shift),
    id: String(row['id']),
    branch_id: row['branch_id'] == null ? null : String(row['branch_id'] as string),
    break_minutes: Number(row['break_minutes'] ?? 0),
    grace_period_minutes: Number(row['grace_period_minutes'] ?? 0),
    active_assignments: Number(row['active_assignments'] ?? 0),
  });
}

export async function listShifts(tenantId: string): Promise<Shift[]> {
  await ensureAttendanceTables();
  const { rows } = await pool.query(`${SHIFT_SELECT} WHERE s.tenant_id::text = $1 ORDER BY s.is_active DESC, s.start_time ASC, s.name ASC`, [tenantId]);
  return rows.map((r) => mapShift(r as Record<string, unknown>));
}

export async function getShift(tenantId: string, id: string): Promise<Shift | null> {
  await ensureAttendanceTables();
  const { rows } = await pool.query(`${SHIFT_SELECT} WHERE s.tenant_id::text = $1 AND s.id::text = $2`, [tenantId, id]);
  return rows[0] ? mapShift(rows[0] as Record<string, unknown>) : null;
}

export async function codeExists(tenantId: string, code: string, excludeId?: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM attendance_shifts
     WHERE tenant_id::text = $1 AND lower(code) = lower($2) AND ($3::text IS NULL OR id::text <> $3)
     LIMIT 1`,
    [tenantId, code, excludeId ?? null]
  );
  return rows.length > 0;
}

export interface ShiftWrite {
  name: string;
  code: string;
  shift_type: string;
  description: string | null;
  start_time: string;
  end_time: string;
  break_minutes: number;
  grace_period_minutes: number;
  applicable_roles: string[] | null;
  department: string | null;
  branch_id: string | null;
  hospital_id: string | null;
  color_code: string;
  is_active: boolean;
}

export async function insertShift(tenantId: string, data: ShiftWrite, userId: string | null): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO attendance_shifts (
       tenant_id, hospital_id, branch_id, name, code, shift_type, applicable_for, description,
       start_time, end_time, break_minutes, grace_period_minutes, applicable_roles, department,
       color_code, is_active, created_by, updated_by
     ) VALUES ($1::uuid, COALESCE($2, 'default'), $3, $4, $5, $6, 'ALL', $7, $8::time, $9::time, $10, $11, $12::text[], $13, $14, $15, $16::uuid, $16::uuid)
     RETURNING id`,
    [
      tenantId,
      data.hospital_id,
      data.branch_id,
      data.name,
      data.code,
      data.shift_type,
      data.description,
      data.start_time,
      data.end_time,
      data.break_minutes,
      data.grace_period_minutes,
      data.applicable_roles,
      data.department,
      data.color_code,
      data.is_active,
      userId,
    ]
  );
  return String(rows[0]!.id);
}

export async function updateShift(tenantId: string, id: string, data: ShiftWrite, userId: string | null): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE attendance_shifts SET
       hospital_id = COALESCE($3, hospital_id), branch_id = $4, name = $5, code = $6, shift_type = $7,
       description = $8, start_time = $9::time, end_time = $10::time, break_minutes = $11,
       grace_period_minutes = $12, applicable_roles = $13::text[], department = $14, color_code = $15,
       is_active = $16, updated_by = $17::uuid, updated_at = NOW()
     WHERE tenant_id::text = $1 AND id::text = $2`,
    [
      tenantId,
      id,
      data.hospital_id,
      data.branch_id,
      data.name,
      data.code,
      data.shift_type,
      data.description,
      data.start_time,
      data.end_time,
      data.break_minutes,
      data.grace_period_minutes,
      data.applicable_roles,
      data.department,
      data.color_code,
      data.is_active,
      userId,
    ]
  );
  return (rowCount ?? 0) > 0;
}

export async function setShiftActive(tenantId: string, id: string, active: boolean, userId: string | null): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE attendance_shifts SET is_active = $3, updated_by = $4::uuid, updated_at = NOW()
     WHERE tenant_id::text = $1 AND id::text = $2`,
    [tenantId, id, active, userId]
  );
  return (rowCount ?? 0) > 0;
}

/** Assignments (any status, including rotations) and attendance records that use the shift. */
export async function countShiftDependents(tenantId: string, id: string): Promise<{ assignments: number; attendance: number }> {
  const { rows } = await pool.query<{ assignments: number; attendance: number }>(
    `SELECT
       (SELECT COUNT(*)::int FROM user_shift_assignments a
         WHERE a.tenant_id::text = $1 AND (a.shift_id::text = $2 OR a.rotation_pattern::text LIKE '%' || $2 || '%')) AS assignments,
       (SELECT COUNT(*)::int FROM attendance_records r WHERE r.tenant_id::text = $1 AND r.shift_id::text = $2) AS attendance`,
    [tenantId, id]
  );
  return rows[0] ?? { assignments: 0, attendance: 0 };
}

export async function deleteShift(tenantId: string, id: string): Promise<boolean> {
  const { rowCount } = await pool.query(`DELETE FROM attendance_shifts WHERE tenant_id::text = $1 AND id::text = $2`, [tenantId, id]);
  return (rowCount ?? 0) > 0;
}

// ----------------------------------------------------
// People (from the existing user tables; nothing hardcoded)
// ----------------------------------------------------

/**
 * Everyone shifts can be assigned to, in this tenant: doctors, hospital staff
 * (nurses, lab technicians, receptionists, ... as recorded in their profile)
 * and administrators. user_id is the id the person logs in with, which is the
 * id attendance records use.
 */
export async function listDirectoryUsers(tenantId: string): Promise<DirectoryUser[]> {
  await ensureAttendanceTables();
  const { rows } = await pool.query<DirectoryUser>(
    `WITH people AS (
       SELECT COALESCE(d.user_account_id::text, d.id::text) AS user_id, d.id::text AS doctor_id, NULL::text AS staff_id,
              d.name, INITCAP(LOWER(COALESCE(NULLIF(ua.role, ''), 'Doctor'))) AS role, 'DOCTOR' AS user_type,
              NULLIF(d.specialization, '') AS department, d.branch_id::text AS branch_id, d.hospital_id::text AS hospital_id,
              UPPER(COALESCE(d.status, 'ACTIVE')) AS status, d.email, 1 AS src
       FROM doctors d
       LEFT JOIN user_accounts ua ON ua.id = d.user_account_id
       WHERE d.tenant_id IS NULL OR d.tenant_id::text = $1
       UNION ALL
       SELECT COALESCE(ua.id::text, hs.id::text), NULL, hs.id::text,
              hs.name, COALESCE(NULLIF(hs.role, ''), 'Staff'), 'STAFF',
              NULL, hs.branch_id::text, hs.hospital_id::text,
              UPPER(COALESCE(hs.status, 'ACTIVE')), hs.email, 2
       FROM hospital_staff hs
       LEFT JOIN user_accounts ua ON hs.email IS NOT NULL AND hs.email <> '' AND lower(ua.username) = lower(hs.email)
       WHERE hs.tenant_id IS NULL OR hs.tenant_id::text = $1
       UNION ALL
       SELECT au.id::text, NULL, NULL,
              COALESCE(NULLIF(au.name, ''), NULLIF(TRIM(CONCAT(au.first_name, ' ', au.last_name)), ''), au.username),
              COALESCE(NULLIF(au.role, ''), 'Admin'), 'ADMIN',
              NULL, NULL, NULL, UPPER(COALESCE(au.status, 'ACTIVE')), au.username, 3
       FROM admin_users au
       WHERE au.tenant_id IS NULL OR au.tenant_id::text = $1
       UNION ALL
       SELECT ua.id::text, NULL, NULL,
              COALESCE(NULLIF(TRIM(CONCAT(ua.first_name, ' ', ua.last_name)), ''), ua.username),
              ua.role, 'ADMIN', NULL, NULL, NULL, UPPER(COALESCE(ua.status, 'ACTIVE')), ua.username, 4
       FROM user_accounts ua
       WHERE upper(ua.role) LIKE '%ADMIN%' AND (ua.tenant_id IS NULL OR ua.tenant_id::text = $1)
     )
     SELECT DISTINCT ON (p.user_id)
            p.user_id, p.doctor_id, p.staff_id, p.name, p.role, p.user_type, p.department,
            p.branch_id, b.name AS branch_name, p.hospital_id, p.status, p.email
     FROM people p
     LEFT JOIN hospital_branches b ON b.id::text = p.branch_id
     WHERE p.user_id IS NOT NULL
     ORDER BY p.user_id, p.src`,
    [tenantId]
  );
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

export async function listBranches(tenantId: string): Promise<{ id: string; name: string; hospital_id: string | null }[]> {
  const { rows } = await pool.query(
    `SELECT id::text, name, hospital_id::text FROM hospital_branches
     WHERE tenant_id IS NULL OR tenant_id::text = $1 ORDER BY name`,
    [tenantId]
  );
  return rows;
}

// ----------------------------------------------------
// Assignments
// ----------------------------------------------------

export interface AssignmentWrite {
  user_id: string;
  user_type: string;
  user_role: string | null;
  shift_id: string | null;
  assignment_type: AssignmentType;
  day_of_week: number | null;
  specific_date: string | null;
  effective_from: string;
  effective_to: string | null;
  is_week_off: boolean;
  rotation_pattern: RotationPattern | null;
  batch_id: string;
  notes: string | null;
  approval_status: string;
}

export async function insertAssignments(
  client: PoolClient,
  tenantId: string,
  rows: AssignmentWrite[],
  assignedBy: string | null
): Promise<number> {
  const chunk = 200;
  let inserted = 0;
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk);
    const values: unknown[] = [];
    const tuples = part.map((r, idx) => {
      const b = idx * 16;
      values.push(
        tenantId,
        r.user_id,
        r.shift_id,
        r.user_type,
        r.user_role,
        r.assignment_type,
        r.day_of_week,
        r.specific_date,
        r.effective_from,
        r.effective_to,
        r.is_week_off,
        r.rotation_pattern ? JSON.stringify(r.rotation_pattern) : null,
        r.batch_id,
        r.notes,
        r.approval_status,
        assignedBy
      );
      return `($${b + 1}::uuid, $${b + 2}::uuid, $${b + 3}::uuid, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}::int, $${b + 8}::date,
        $${b + 9}::date, $${b + 10}::date, $${b + 11}, $${b + 12}::jsonb, $${b + 13}::uuid, $${b + 14}, $${b + 15}, $${b + 16}::uuid)`;
    });
    const res = await client.query(
      // Only generated $n placeholders are interpolated; every value is bound.
      `INSERT INTO user_shift_assignments (
         tenant_id, user_id, shift_id, user_type, user_role, assignment_type, day_of_week, specific_date,
         effective_from, effective_to, is_week_off, rotation_pattern, batch_id, notes, approval_status, assigned_by
       ) VALUES ${tuples.join(', ') /* eslint-disable-line no-restricted-syntax */}`,
      values
    );
    inserted += res.rowCount ?? 0;
  }
  return inserted;
}

/**
 * Active assignments of the given users, locked for the rest of the transaction.
 *
 * Row locks alone do not protect someone who has no assignment yet, so each
 * person is locked first. A second request for the same person waits here, and
 * its SELECT then sees what the first one committed.
 */
export async function lockActiveAssignments(
  client: PoolClient,
  tenantId: string,
  userIds: string[]
): Promise<ShiftAssignment[]> {
  // Sorted keys: overlapping requests lock people in the same order (no deadlock).
  await client.query(
    `SELECT pg_advisory_xact_lock(k.key)
     FROM (
       SELECT DISTINCT hashtextextended('shift-assignment:' || lower($1::text) || ':' || lower(u), 0) AS key
       FROM unnest($2::text[]) AS u
       ORDER BY key
     ) k`,
    [tenantId, userIds]
  );
  const { rows } = await client.query(
    `SELECT * FROM user_shift_assignments
     WHERE tenant_id::text = $1 AND status = 'ACTIVE' AND user_id::text = ANY($2::text[])
     FOR UPDATE`,
    [tenantId, userIds]
  );
  return rows.map((r) => normalizeAssignment(r as Record<string, unknown>));
}

export async function cancelAssignment(
  db: PoolClient | typeof pool,
  tenantId: string,
  id: string,
  userId: string | null,
  reason: string | null
): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE user_shift_assignments SET status = 'CANCELLED', cancelled_by = $3::uuid, cancelled_at = NOW(),
       cancel_reason = $4, updated_at = NOW()
     WHERE tenant_id::text = $1 AND id::text = $2 AND status = 'ACTIVE'`,
    [tenantId, id, userId, reason]
  );
  return (rowCount ?? 0) > 0;
}

export async function setAssignmentEnd(
  db: PoolClient | typeof pool,
  tenantId: string,
  id: string,
  effectiveTo: string | null,
  notes?: string | null
): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE user_shift_assignments SET effective_to = $3::date, notes = COALESCE($4, notes), updated_at = NOW()
     WHERE tenant_id::text = $1 AND id::text = $2 AND status = 'ACTIVE'`,
    [tenantId, id, effectiveTo, notes ?? null]
  );
  return (rowCount ?? 0) > 0;
}

export async function getAssignment(tenantId: string, id: string): Promise<ShiftAssignment | null> {
  const { rows } = await pool.query(`SELECT * FROM user_shift_assignments WHERE tenant_id::text = $1 AND id::text = $2`, [tenantId, id]);
  return rows[0] ? normalizeAssignment(rows[0] as Record<string, unknown>) : null;
}

export interface AssignmentListFilters {
  userId?: string | undefined;
  shiftId?: string | undefined;
  type?: string | undefined;
  status?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  limit?: number | undefined;
}

export async function listAssignments(
  tenantId: string,
  f: AssignmentListFilters
): Promise<(ShiftAssignment & { shift_name: string | null; shift_code: string | null; color_code: string | null })[]> {
  await ensureAttendanceTables();
  const { rows } = await pool.query(
    `SELECT a.*, s.name AS shift_name, s.code AS shift_code, s.color_code
     FROM user_shift_assignments a
     LEFT JOIN attendance_shifts s ON s.id = a.shift_id
     WHERE a.tenant_id::text = $1
       AND ($2::text IS NULL OR a.user_id::text = $2)
       AND ($3::text IS NULL OR a.shift_id::text = $3 OR a.rotation_pattern::text LIKE '%' || $3 || '%')
       AND ($4::text IS NULL OR COALESCE(a.assignment_type,
             CASE WHEN a.specific_date IS NOT NULL THEN 'DAILY' WHEN a.day_of_week IS NOT NULL THEN 'WEEKLY' ELSE 'DATE_RANGE' END) = $4)
       AND ($5::text IS NULL OR a.status = $5)
       AND ($6::date IS NULL OR COALESCE(a.specific_date, a.effective_to, 'infinity'::date) >= $6::date)
       AND ($7::date IS NULL OR COALESCE(a.specific_date, a.effective_from) <= $7::date)
     ORDER BY a.created_at DESC
     LIMIT $8`,
    [tenantId, f.userId ?? null, f.shiftId ?? null, f.type ?? null, f.status ?? null, f.from ?? null, f.to ?? null, f.limit ?? 1000]
  );
  return rows.map((r) => ({
    ...normalizeAssignment(r as Record<string, unknown>),
    shift_name: (r as Record<string, unknown>)['shift_name'] as string | null,
    shift_code: (r as Record<string, unknown>)['shift_code'] as string | null,
    color_code: (r as Record<string, unknown>)['color_code'] as string | null,
  }));
}
