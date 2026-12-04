import { queryOne } from '@/db/query.js';
import { logger } from '@/lib/logger.js';
import { notificationService } from '@/modules/notifications/notification.service.js';
import { NotificationType, type NotificationPayload } from '@/modules/notifications/notification.types.js';

import { appointmentReminderService } from './appointmentReminder.service.js';
import { formatAppointmentDateTime } from './appointments.formatter.js';

/**
 * Notifications for an appointment edited through PUT /appointments/:id
 * (the admin web's edit form): it can move the time, change or remove the
 * doctor, and change the status in one save, and until now told nobody.
 *
 * Compares the appointment before and after the save and tells each person
 * only what changed for them. Messages carry dates and times, never clinical
 * details. Everything here is best effort: a failure is logged and never
 * affects the save.
 */

export interface AppointmentSnapshot {
  id: string;
  patientId: string;
  doctorId: string | null | undefined;
  scheduledStart: string;
  status: string;
  updatedAt?: string | undefined;
}

export interface UpdateContext {
  /** The doctor record of whoever made the change, if they are a doctor: they are not notified of their own change. */
  actorDoctorId?: string | null | undefined;
  actorUserId: string;
  cancellationReason?: string | undefined;
}

type Send = (id: string, payload: NotificationPayload) => Promise<unknown>;

function sameInstant(a: string, b: string): boolean {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  return Number.isNaN(ta) || Number.isNaN(tb) ? a === b : ta === tb;
}

function payload(
  type: NotificationType,
  title: string,
  body: string,
  appointmentId: string,
  key: string,
  extra: Record<string, unknown> = {},
): NotificationPayload {
  return {
    type,
    title,
    body,
    entityType: 'APPOINTMENT',
    entityId: appointmentId,
    route: 'AppointmentDetail',
    idempotencyKey: key,
    data: { type, appointmentId, screen: 'AppointmentDetail', ...extra },
  };
}

/** Work out who to tell what. Pure, so it can be tested without a database. */
export function planAppointmentUpdateNotifications(
  before: AppointmentSnapshot,
  after: AppointmentSnapshot,
  ctx: UpdateContext,
): { toPatient: NotificationPayload[]; toDoctors: { doctorId: string; payload: NotificationPayload }[] } {
  const toPatient: NotificationPayload[] = [];
  const toDoctors: { doctorId: string; payload: NotificationPayload }[] = [];
  const version = after.updatedAt ?? after.scheduledStart;
  const { dateStr, timeStr } = formatAppointmentDateTime(after.scheduledStart);
  const isActor = (doctorId: string | null | undefined) =>
    Boolean(doctorId) && (doctorId === ctx.actorDoctorId || doctorId === ctx.actorUserId);
  const tellDoctor = (doctorId: string | null | undefined, p: NotificationPayload) => {
    if (doctorId && !isActor(doctorId)) toDoctors.push({ doctorId, payload: p });
  };

  const statusChanged = before.status !== after.status;
  const doctorChanged = (before.doctorId ?? null) !== (after.doctorId ?? null);
  const timeChanged = !sameInstant(before.scheduledStart, after.scheduledStart);

  if (statusChanged && after.status === 'cancelled') {
    const reasonText = ctx.cancellationReason ? ` Reason: ${ctx.cancellationReason}` : '';
    toPatient.push(
      payload(
        NotificationType.APPOINTMENT_CANCELLED,
        'Appointment Cancelled',
        `Your appointment on ${dateStr} at ${timeStr} has been cancelled.${reasonText}`,
        after.id,
        `appt_cancel:${after.id}`,
        { reason: ctx.cancellationReason ?? '' },
      ),
    );
    tellDoctor(
      before.doctorId,
      payload(
        NotificationType.APPOINTMENT_CANCELLED,
        'Appointment Cancelled',
        `An appointment scheduled for ${dateStr} at ${timeStr} has been cancelled by the clinic.`,
        after.id,
        `doc_appt_cancel:${after.id}`,
      ),
    );
    return { toPatient, toDoctors };
  }

  if (doctorChanged) {
    if (after.doctorId) {
      toPatient.push(
        payload(
          NotificationType.APPOINTMENT_DOCTOR_CHANGED,
          'Doctor Changed',
          `Your appointment on ${dateStr} at ${timeStr} is now with a different doctor. Open the appointment to see the details.`,
          after.id,
          `appt_doctor:${after.id}:${version}`,
        ),
      );
      tellDoctor(
        after.doctorId,
        payload(
          NotificationType.APPOINTMENT_BOOKED,
          'Appointment Assigned',
          `An appointment on ${dateStr} at ${timeStr} has been assigned to you.`,
          after.id,
          `doc_appt_assigned:${after.id}:${after.doctorId}:${version}`,
        ),
      );
    }
    tellDoctor(
      before.doctorId,
      payload(
        NotificationType.APPOINTMENT_UNASSIGNED,
        'Appointment Reassigned',
        `An appointment on ${dateStr} at ${timeStr} is no longer assigned to you.`,
        after.id,
        `doc_appt_unassigned:${after.id}:${before.doctorId ?? ''}:${version}`,
      ),
    );
  }

  if (timeChanged) {
    toPatient.push(
      payload(
        NotificationType.APPOINTMENT_RESCHEDULED,
        '🗓️ Appointment Rescheduled',
        `Your appointment has been rescheduled to ${dateStr} at ${timeStr}.`,
        after.id,
        `appt_resched:${after.id}:${after.scheduledStart}`,
        { date: dateStr, time: timeStr, status: 'rescheduled', scheduledStart: after.scheduledStart },
      ),
    );
    // A newly assigned doctor already heard the time in their assignment message.
    if (!doctorChanged) {
      tellDoctor(
        after.doctorId,
        payload(
          NotificationType.APPOINTMENT_RESCHEDULED,
          '🗓️ Appointment Rescheduled',
          `An appointment has been rescheduled by the clinic to ${dateStr} at ${timeStr}.`,
          after.id,
          `doc_appt_resched:${after.id}:${after.scheduledStart}`,
          { date: dateStr, time: timeStr, scheduledStart: after.scheduledStart },
        ),
      );
    }
  }

  if (statusChanged && after.status === 'confirmed' && !timeChanged && !doctorChanged) {
    toPatient.push(
      payload(
        NotificationType.APPOINTMENT_CONFIRMED,
        'Appointment Confirmed',
        `Your appointment on ${dateStr} at ${timeStr} is confirmed.`,
        after.id,
        `appt_confirmed:${after.id}:${version}`,
      ),
    );
  }

  return { toPatient, toDoctors };
}

/** appointments.doctor_id holds either the doctor record id or its account id: compare in one form. */
async function canonicalDoctorId(id: string | null | undefined): Promise<string | null> {
  if (!id) return null;
  const row = await queryOne<{ id: string }>(
    'SELECT id::text AS id FROM doctors WHERE id::text = $1 OR user_account_id::text = $1 LIMIT 1',
    [id],
  ).catch(() => null);
  return row?.id ?? id;
}

/** Send what changed, and keep the appointment reminders in step with the new time or status. */
export async function notifyAppointmentUpdated(
  before: AppointmentSnapshot,
  after: AppointmentSnapshot,
  ctx: UpdateContext,
  send: { toPatient: Send; toDoctor: Send } = {
    toPatient: (id, p) => notificationService.sendToPatient(id, p),
    toDoctor: (id, p) => notificationService.sendToDoctor(id, p),
  },
): Promise<void> {
  let plan: ReturnType<typeof planAppointmentUpdateNotifications>;
  try {
    const [beforeDoctor, afterDoctor] = await Promise.all([
      canonicalDoctorId(before.doctorId),
      canonicalDoctorId(after.doctorId),
    ]);
    const actorDoctorId = await canonicalDoctorId(ctx.actorDoctorId);
    plan = planAppointmentUpdateNotifications(
      { ...before, doctorId: beforeDoctor },
      { ...after, doctorId: afterDoctor },
      { ...ctx, actorDoctorId },
    );
  } catch (err) {
    logger.warn({ err, appointmentId: after.id }, '[Appointment] Could not work out update notifications');
    return;
  }

  for (const p of plan.toPatient) {
    void Promise.resolve(send.toPatient(after.patientId, p)).catch((err: unknown) =>
      logger.warn({ err, appointmentId: after.id, type: p.type }, '[FCM] Failed to send appointment update to patient'),
    );
  }
  for (const { doctorId, payload: p } of plan.toDoctors) {
    void Promise.resolve(send.toDoctor(doctorId, p)).catch((err: unknown) =>
      logger.warn({ err, appointmentId: after.id, type: p.type }, '[FCM] Failed to send appointment update to doctor'),
    );
  }

  if (before.status !== after.status && after.status === 'cancelled') {
    void appointmentReminderService.cancelRemindersForAppointment(after.id).catch((err: unknown) =>
      logger.warn({ err, appointmentId: after.id }, '[ReminderService] Failed to cancel reminders'),
    );
  } else if (!sameInstant(before.scheduledStart, after.scheduledStart)) {
    void appointmentReminderService
      .rescheduleRemindersForAppointment({
        id: after.id,
        patientId: after.patientId,
        scheduledStart: after.scheduledStart,
      })
      .catch((err: unknown) =>
        logger.warn({ err, appointmentId: after.id }, '[ReminderService] Failed to reschedule reminders'),
      );
  }
}
