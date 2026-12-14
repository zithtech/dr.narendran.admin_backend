/**
 * Notification categories: what a user can switch on or off, and what the
 * clients group, filter and pick an icon by.
 *
 * Every notification type maps to one category by name, so types added later
 * still land somewhere sensible. `system` (account, security, support,
 * orders, medicine schedules, feedback and anything unrecognised) cannot be
 * switched off through ordinary preferences.
 */

export const NOTIFICATION_CATEGORIES = [
  'appointments',
  'reminders',
  'prescriptions',
  'records',
  'chat',
  'announcements',
  'system',
] as const;

export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

/** Categories a user may disable. */
export const OPTIONAL_CATEGORIES: readonly NotificationCategory[] = [
  'appointments',
  'reminders',
  'prescriptions',
  'records',
  'chat',
  'announcements',
];

export function isNotificationCategory(value: unknown): value is NotificationCategory {
  return typeof value === 'string' && (NOTIFICATION_CATEGORIES as readonly string[]).includes(value);
}

export function categoryOfType(type: string | null | undefined): NotificationCategory {
  const t = (type ?? '').toUpperCase();
  if (t === 'APPOINTMENT_REMINDER' || t.startsWith('FOLLOW_UP_REMINDER') || t === 'DOCTOR_RESCHEDULE_REMINDER') {
    return 'reminders';
  }
  if (t.startsWith('PRESCRIPTION')) return 'prescriptions';
  if (t.startsWith('LAB_') || t.startsWith('MEDICAL_RECORD') || t === 'PATIENT_REPORT_AVAILABLE') return 'records';
  if (t.includes('CHAT') || t === 'DOCTOR_MESSAGE' || t === 'PATIENT_MESSAGE') return 'chat';
  if (t === 'ANNOUNCEMENT') return 'announcements';
  if (
    t.startsWith('APPOINTMENT') ||
    t.includes('RESCHEDULE') ||
    t === 'NEW_APPOINTMENT' ||
    t === 'FOLLOW_UP_BOOKED' ||
    t === 'NEW_PATIENT' ||
    t === 'PRESCRIPTION_REQUIRED'
  ) {
    return 'appointments';
  }
  return 'system';
}
