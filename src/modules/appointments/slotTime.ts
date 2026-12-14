import { BadRequestError } from '@/http/errors.js';

import type { AppointmentSlot } from './appointments.types.js';

const DEFAULT_SLOT_MINUTES = 30;

const toMinutes = (time: string | undefined): number | null => {
  const match = /^(\d{1,2}):(\d{2})/.exec(time ?? '');
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
};

/** When a slot ends. Slot times are clinic time (IST), whatever the server's timezone. */
function slotEndMs(slot: Pick<AppointmentSlot, 'slotTime' | 'start_time' | 'end_time'>): number {
  const start = toMinutes(slot.start_time);
  const end = toMinutes(slot.end_time);
  let minutes = start === null || end === null ? DEFAULT_SLOT_MINUTES : end - start;
  if (minutes <= 0) minutes += 24 * 60;
  return new Date(`${slot.slotTime}+05:30`).getTime() + minutes * 60_000;
}

/**
 * A slot is past once it has ended. The slot in progress still counts as
 * current, so a walk-in can be booked into it while it is free.
 */
export function isPastSlot(
  slot: Pick<AppointmentSlot, 'slotTime' | 'start_time' | 'end_time'>,
  nowMs: number = Date.now(),
): boolean {
  return !(slotEndMs(slot) > nowMs);
}

/** Refuses a slot that has passed. Call it wherever an appointment is given a slot. */
export function assertSlotNotPast(slot: Pick<AppointmentSlot, 'slotTime' | 'start_time' | 'end_time'>): void {
  if (isPastSlot(slot)) {
    throw new BadRequestError('This time slot has already passed. Please choose a current or upcoming slot.');
  }
}
