import type { Request, Response } from 'express';
import { z } from 'zod';

import { pool } from '@/db/pool.js';
import { ConflictError, NotFoundError, UnauthorizedError } from '@/http/errors.js';
import type { ValidatedData } from '@/http/middleware/validate.js';

/**
 * How far a visit has come on the day itself (checked in, in consultation) and the staff's own
 * note about it, for Today's Schedule.
 *
 * Both are rows of appointment_status_history. `appointments.status` stays as it is, because the
 * mobile apps, reminders and reports only know its present values. The note is not
 * `consultation_notes`: patients read that one in their app.
 */

const CHECKED_IN = 'checked_in';
const IN_CONSULTATION = 'in_consultation';
const STEP_UNDONE = 'visit_step_undone';
const STAFF_NOTE = 'staff_note';
const EVENTS = [CHECKED_IN, IN_CONSULTATION, STEP_UNDONE, STAFF_NOTE];

const OPEN_STATUSES = ['scheduled', 'confirmed', 'rescheduled'];

export interface VisitProgress {
  checkedInAt?: string;
  consultationStartedAt?: string;
  staffNote?: string;
}

export interface VisitEvent {
  status: string;
  notes: string | null;
  changedAt: Date | string;
}

const DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' });
const dayOf = (at: Date | string) => DAY.format(new Date(at));

/**
 * Plays the events back, oldest first. Steps only count on the day of the visit, so a visit that
 * is moved to another day starts again as booked; the note stays with it.
 */
export function foldVisitEvents(
  events: VisitEvent[],
  scheduledStart: Date | string,
): VisitProgress {
  const visitDay = dayOf(scheduledStart);
  const progress: VisitProgress = {};
  for (const { status, notes, changedAt } of events) {
    if (status === STAFF_NOTE) {
      if (notes) progress.staffNote = notes;
      else delete progress.staffNote;
      continue;
    }
    if (dayOf(changedAt) !== visitDay) continue;
    const at = new Date(changedAt).toISOString();
    if (status === CHECKED_IN) progress.checkedInAt = at;
    else if (status === IN_CONSULTATION) progress.consultationStartedAt = at;
    else if (progress.consultationStartedAt) delete progress.consultationStartedAt;
    else delete progress.checkedInAt;
  }
  return progress;
}

type Queryable = Pick<typeof pool, 'query'>;

const EVENTS_SQL = `
  SELECT appointment_id AS "appointmentId", status, notes, changed_at AS "changedAt"
  FROM appointment_status_history
  WHERE appointment_id = ANY($1::uuid[]) AND status = ANY($2::text[])
  ORDER BY changed_at ASC
`;

/** Progress and note of several visits, by appointment id. */
export async function getVisitProgress(
  visits: { id: string; scheduledStart: Date | string }[],
  db: Queryable = pool,
): Promise<Map<string, VisitProgress>> {
  if (visits.length === 0) return new Map();
  const { rows } = await db.query<VisitEvent & { appointmentId: string }>(EVENTS_SQL, [
    visits.map((v) => v.id),
    EVENTS,
  ]);
  return new Map(
    visits.map((v) => [
      v.id,
      foldVisitEvents(
        rows.filter((r) => r.appointmentId === v.id),
        v.scheduledStart,
      ),
    ]),
  );
}

export const visitStepSchema = z.object({
  action: z.enum(['check_in', 'start_consultation', 'undo']),
});
export const staffNoteSchema = z.object({
  note: z.string().trim().max(1000, 'Note must be under 1000 characters'),
});

type VisitAction = z.infer<typeof visitStepSchema>['action'];

/** The event that records the action; throws when the visit is not at that point. */
export function eventForAction(
  action: VisitAction,
  visit: { status: string; scheduledStart: Date | string },
  progress: VisitProgress,
  now: Date,
): string {
  if (!OPEN_STATUSES.includes(visit.status)) {
    throw new ConflictError(`This appointment is already ${visit.status.replace('_', ' ')}.`);
  }
  if (dayOf(visit.scheduledStart) !== dayOf(now)) {
    throw new ConflictError('This can only be done on the day of the appointment.');
  }
  if (action === 'undo') {
    if (!progress.checkedInAt && !progress.consultationStartedAt) {
      throw new ConflictError('There is no step to undo.');
    }
    return STEP_UNDONE;
  }
  if (progress.consultationStartedAt) {
    throw new ConflictError('The consultation has already started.');
  }
  if (action === 'start_consultation') return IN_CONSULTATION;
  if (progress.checkedInAt) throw new ConflictError('The patient is already checked in.');
  return CHECKED_IN;
}

/** Adds one event while holding the appointment, so a double click cannot record it twice. */
async function record(
  appointmentId: string,
  userId: string,
  eventOf: (
    visit: { status: string; scheduledStart: Date },
    progress: VisitProgress,
  ) => { status: string; notes: string | null },
): Promise<VisitProgress> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ status: string; scheduledStart: Date }>(
      `SELECT status, scheduled_start AS "scheduledStart" FROM appointments WHERE id = $1 FOR UPDATE`,
      [appointmentId],
    );
    const visit = rows[0];
    if (!visit) throw new NotFoundError('Appointment not found');

    const key = { id: appointmentId, scheduledStart: visit.scheduledStart };
    const before = await getVisitProgress([key], client);
    const event = eventOf(visit, before.get(appointmentId) ?? {});
    // clock_timestamp: now() is when the transaction began, which may be before the lock was won.
    await client.query(
      `INSERT INTO appointment_status_history (appointment_id, status, changed_by, notes, changed_at)
       VALUES ($1, $2, $3, $4, clock_timestamp())`,
      [appointmentId, event.status, userId, event.notes],
    );
    const after = await getVisitProgress([key], client);
    await client.query('COMMIT');
    return after.get(appointmentId) ?? {};
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// POST /appointments/:id/visit-step
export async function recordVisitStep(
  input: ValidatedData<{ body: typeof visitStepSchema }>,
  req: Request,
  res: Response,
): Promise<void> {
  if (!req.user) throw new UnauthorizedError('Authentication required.');
  const data = await record(String(req.params['id']), req.user.id, (visit, progress) => ({
    status: eventForAction(input.body.action, visit, progress, new Date()),
    notes: null,
  }));
  res.status(200).json({ status: 'success', data });
}

// PUT /appointments/:id/staff-note
export async function saveStaffNote(
  input: ValidatedData<{ body: typeof staffNoteSchema }>,
  req: Request,
  res: Response,
): Promise<void> {
  if (!req.user) throw new UnauthorizedError('Authentication required.');
  const data = await record(String(req.params['id']), req.user.id, () => ({
    status: STAFF_NOTE,
    notes: input.body.note || null,
  }));
  res.status(200).json({ status: 'success', data });
}
