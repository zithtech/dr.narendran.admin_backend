import type { Request } from 'express';

import { mapDatabaseError } from '@/db/errors.js';
import { pool } from '@/db/pool.js';
import { ForbiddenError, UnauthorizedError } from '@/http/errors.js';

/** The part of the hospital a login may work in, always read from the database. */
export interface WardScope {
  tenantId: string;
  /** Set when the login belongs to one branch; null means every branch of the tenant. */
  branchId: string | null;
  /** The signed-in user, recorded on admission history. */
  userId?: string | undefined;
  userName?: string | undefined;
}

/**
 * The tenant whose records this database holds. System administrators are stored
 * under another tenant, or none, although they manage the hospital of the database
 * they are signed in to.
 */
async function getDatabaseTenant(): Promise<string | null> {
  const { rows } = await pool.query<{ id: string }>(
    'SELECT id FROM tenants WHERE LOWER(database_name) = LOWER(current_database()) LIMIT 1',
  );
  return rows[0]?.id ?? null;
}

const FULL_NAME = `NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '')`;

/**
 * Resolves the tenant and branch of the signed-in user. The app's database login
 * bypasses row level security, so every rooms / beds / bookings query filters by
 * this scope itself. Values sent by the client are never used for it.
 *
 * A doctor or staff login whose profile has a branch is limited to that branch;
 * administrators, and logins with no branch on their profile, see the whole tenant.
 */
export async function getWardScope(req: Request): Promise<WardScope> {
  const user = req.user;
  if (!user) throw new UnauthorizedError();

  const { rows } = await pool.query<{
    tenant_id: string | null;
    username: string;
    display_name: string | null;
    is_system_admin: boolean;
  }>(
    `SELECT tenant_id, username, ${FULL_NAME} AS display_name, FALSE AS is_system_admin
       FROM user_accounts WHERE id = $1
     UNION ALL
     SELECT tenant_id, username, COALESCE(NULLIF(TRIM(name), ''), ${FULL_NAME}), UPPER(role) = 'SUPER_ADMIN'
       FROM admin_users WHERE id = $1
     UNION ALL
     SELECT NULL, email, COALESCE(NULLIF(TRIM(name), ''), ${FULL_NAME}), TRUE
       FROM master_admin_users WHERE id = $1
     UNION ALL
     SELECT tenant_id, username, NULLIF(TRIM(name), ''), FALSE
       FROM tenant_admin_master_login WHERE id = $1
     LIMIT 1`,
    [user.id],
  );
  const account = rows[0];
  const tenantId =
    (account?.is_system_admin ? await getDatabaseTenant() : null) ?? account?.tenant_id;
  if (!account || !tenantId) {
    throw new ForbiddenError('Your account is not linked to a hospital.');
  }
  const who = {
    userId: user.id,
    userName: account.display_name ?? account.username,
  };
  if (user.role === 'admin') return { tenantId, branchId: null, ...who };

  const { rows: profiles } = await pool.query<{ branch_id: string }>(
    `SELECT branch_id FROM doctors
      WHERE user_account_id = $1 AND tenant_id = $2 AND branch_id IS NOT NULL
     UNION ALL
     SELECT branch_id FROM hospital_staff
      WHERE (id = $1 OR LOWER(email) = LOWER($3)) AND tenant_id = $2 AND branch_id IS NOT NULL
     LIMIT 1`,
    [user.id, tenantId, account.username],
  );
  return { tenantId, branchId: profiles[0]?.branch_id ?? null, ...who };
}

const HAS_HISTORY = (thing: string) =>
  `This ${thing} has admission history, so it cannot be deleted or moved to another branch. Mark it Inactive instead.`;

/** Turns constraint violations on the ward tables into clear messages. */
export function wardDatabaseError(error: unknown): Error {
  return mapDatabaseError(error, {
    uq_wards_branch_code: 'This ward code already exists in the selected branch.',
    uq_wards_branch_name: 'This ward name already exists in the selected branch.',
    uq_rooms_branch_number: 'This room number already exists in the selected branch.',
    uq_beds_room_number: 'This bed number already exists in the selected room.',
    uq_beds_room_position: 'Another bed already uses this position in the room.',
    uq_bed_types_name: 'A bed type with this name already exists.',
    uq_bed_tags_name: 'A bed tag with this name already exists.',
    uq_bed_bookings_active_bed: 'This bed has just been booked for another patient.',
    uq_bed_assignments_open_bed: 'This bed has just been booked for another patient.',
    uq_bed_bookings_open_patient:
      'This patient already has an open admission. Transfer or discharge them instead.',
    fk_rooms_ward: 'This ward has rooms. Move or delete its rooms first.',
    fk_beds_room: 'This room has beds, so it cannot be deleted or moved to another branch.',
    fk_beds_bed_type: 'This bed type is used by beds. Mark it Inactive instead.',
    fk_bed_tag_links_tag: 'This bed tag is used by beds. Mark it Inactive instead.',
    fk_bed_bookings_room: HAS_HISTORY('room'),
    fk_bed_bookings_bed: HAS_HISTORY('bed'),
    fk_bed_assignments_room: HAS_HISTORY('room'),
    fk_bed_assignments_bed: HAS_HISTORY('bed'),
    bed_booking_events_from_bed_id_fkey: HAS_HISTORY('bed'),
    bed_booking_events_to_bed_id_fkey: HAS_HISTORY('bed'),
  });
}

/**
 * Message for a patient, branch or hospital that cannot be deleted because rooms
 * or bed bookings still refer to it; null for any other error.
 */
export function wardDeleteBlockedMessage(error: unknown): string | null {
  switch ((error as { constraint?: unknown } | null)?.constraint) {
    case 'bed_bookings_patient_id_fkey':
      return 'A patient with bed bookings cannot be deleted.';
    case 'rooms_branch_id_fkey':
    case 'beds_branch_id_fkey':
    case 'bed_bookings_branch_id_fkey':
    case 'wards_branch_id_fkey':
    case 'bed_assignments_branch_id_fkey':
    case 'bed_booking_events_branch_id_fkey':
      return 'A branch with wards or rooms cannot be deleted. Delete its rooms first.';
    default:
      return null;
  }
}
