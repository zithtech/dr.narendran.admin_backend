import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { queryOne } from '@/db/query.js';
import { NotFoundError } from '@/http/errors.js';

import { getDoctorIdByUserId } from './appointments.repository.js';

/**
 * Doctor accounts may only see and act on their own appointments.
 *
 * Admins and other staff keep their existing access (governed by RBAC), and
 * patients keep the ownership checks the service already applies. Only
 * accounts with a doctor role are narrowed here, on the server, so a doctor
 * cannot reach another doctor's appointments by editing query parameters or
 * URLs.
 *
 * An appointment's doctor_id may hold either the doctor record id or the
 * doctor's user account id (both are used across the codebase), so ownership
 * accepts either.
 */

type AuthUser = NonNullable<Request['user']>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Same rule the RBAC service and the web app use to recognise a doctor role. */
function isDoctorRoleName(name: string): boolean {
  const upper = name.trim().toUpperCase();
  if (upper === 'ADMIN' || upper === 'SUPER_ADMIN') return false;
  return upper === 'DOCTOR' || upper === 'PHYSICIAN' || upper === 'CLINICIAN' || upper.includes('DOCTOR');
}

export function isDoctorAccount(user: AuthUser | undefined): boolean {
  if (!user || user.role === 'patient') return false;
  if (user.role === 'doctor') return true;
  return Boolean(user.rbacRole && isDoctorRoleName(user.rbacRole));
}

/**
 * The id that identifies this doctor's appointments: their doctor record id,
 * found through the account link first. Falls back to the account id itself,
 * which matches appointments filed under it and nothing else, so an account
 * with no doctor record sees no one else's appointments.
 */
export async function ownDoctorId(userId: string): Promise<string> {
  const linked = await queryOne<{ id: string }>(
    'SELECT id::text AS id FROM doctors WHERE user_account_id::text = $1 LIMIT 1',
    [userId],
  );
  if (linked?.id) return linked.id;
  return (await getDoctorIdByUserId(userId)) ?? userId;
}

/** For list endpoints: a doctor's own id, overriding any doctorId they asked for; otherwise what was asked. */
export async function scopedDoctorId(
  user: AuthUser,
  requested: string | undefined,
): Promise<string | undefined> {
  if (!isDoctorAccount(user)) return requested;
  return ownDoctorId(user.id);
}

export async function doctorOwnsAppointment(appointmentId: string, userId: string): Promise<boolean> {
  const doctorId = await ownDoctorId(userId);
  const row = await queryOne<{ owned: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM appointments a
       LEFT JOIN doctors d ON (a.doctor_id::text = d.id::text OR a.doctor_id::text = d.user_account_id::text)
       WHERE a.id::text = $1
         AND (a.doctor_id::text = $2 OR a.doctor_id::text = $3
              OR d.id::text = $2 OR d.user_account_id::text = $3)
     ) AS owned`,
    [appointmentId, doctorId, userId],
  );
  return row?.owned === true;
}

/**
 * Router middleware: for doctor accounts, every `/:id...` appointment route
 * (details, update, reschedule, cancel, complete, prescriptions, reschedule
 * requests) answers 404 unless the appointment is theirs - the same answer
 * as for an appointment that does not exist, so nothing is revealed.
 * Other paths (lists, availability, doctor-* views) pass through untouched.
 */
export const restrictDoctorToOwnAppointments: RequestHandler = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  const firstSegment = req.path.split('/')[1] ?? '';
  if (!UUID.test(firstSegment) || !isDoctorAccount(req.user)) {
    next();
    return;
  }
  void doctorOwnsAppointment(firstSegment, req.user!.id)
    .then((owned) => {
      next(owned ? undefined : new NotFoundError('Appointment not found'));
    })
    .catch(next);
};
