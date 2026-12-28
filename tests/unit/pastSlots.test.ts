import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ calls: [] as string[], currentSlotId: 'old-slot' }));

vi.mock('@/db/pool.js', () => {
  const query = vi.fn((sql: string) => {
    state.calls.push(sql);
    let rows: Record<string, unknown>[] = [];
    if (sql.includes('FROM doctor_availability da')) {
      // Friday 2027-01-15, 10:00-17:00 in 30 minute slots.
      rows = [{ day_of_week: 'FRIDAY', start_time: '10:00:00', end_time: '17:00:00', status: 'ACTIVE', slot_length: 30 }];
    } else if (sql.includes('FROM doctors') && !sql.includes('FROM appointments a')) {
      // The doctor lookup; the appointment list also reads doctors, joined to appointments.
      rows = [{ id: 'd-1', userId: 'd-1', fullName: 'Asha', user_account_id: null, status: 'ACTIVE' }];
    } else if (sql.includes('FROM appointments') && sql.includes('slot_id, status')) {
      rows = [{ id: 'a-1', doctor_id: 'd-1', patient_id: 'p-1', slot_id: state.currentSlotId, status: 'scheduled' }];
    }
    return Promise.resolve({ rows, rowCount: rows.length });
  });
  return { pool: { query, connect: () => Promise.resolve({ query, release: () => undefined }) } };
});

import * as repo from '../../src/modules/appointments/appointments.repository.js';
import * as service from '../../src/modules/appointments/appointments.service.js';
import { isPastSlot } from '../../src/modules/appointments/slotTime.js';

const DAY = '2027-01-15';
const ist = (time: string) => new Date(`${DAY}T${time}:00+05:30`);
const id = (time: string) => repo.generateSlotId('d-1', DAY, `${time}:00`);
const PASSED = /already passed/;

describe('past appointment slots', () => {
  beforeEach(() => {
    state.calls = [];
    state.currentSlotId = 'old-slot';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(ist('15:00'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts a slot as past only once it has ended', () => {
    const slot = { slotTime: `${DAY}T15:00:00`, start_time: '15:00:00', end_time: '15:30:00' };
    expect(isPastSlot(slot, ist('15:29').getTime())).toBe(false);
    expect(isPastSlot(slot, ist('15:30').getTime())).toBe(true);
    // A slot running to midnight, and one with no end time (30 minutes).
    expect(isPastSlot({ slotTime: `${DAY}T23:30:00`, start_time: '23:30:00', end_time: '00:00:00' }, ist('23:45').getTime())).toBe(false);
    expect(isPastSlot({ slotTime: `${DAY}T15:00:00` }, ist('15:29').getTime())).toBe(false);
  });

  it('returns past slots flagged, and leaves them out of the available count and next slot', async () => {
    const { summaries, nextAvailableSlot } = await service.getSlots(DAY, 1, 'd-1', 'all');
    const day = summaries[0]!;
    expect(day.slots).toHaveLength(14);
    expect(day.slots.filter((s) => s.isPast).map((s) => s.start_time?.slice(0, 5)).at(-1)).toBe('14:30');
    expect(day.availableCount).toBe(4);
    expect(nextAvailableSlot).toBe(`${DAY}T15:00:00`);
  });

  it('refuses to book a past slot, by id or by date and time', async () => {
    await expect(service.createAppointment('p-1', { doctorId: 'd-1', slotId: id('14:00'), purpose: 'x' })).rejects.toThrow(PASSED);
    await expect(
      service.createAppointment('p-1', { doctorId: 'd-1', appointmentDate: DAY, appointmentTime: '10:00', purpose: 'x' }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(state.calls.some((sql) => sql.includes('INSERT INTO appointments'))).toBe(false);
  });

  it('refuses to move an appointment to a past slot', async () => {
    const move = { appointmentId: 'a-1', userId: 'u-1', isAdmin: true };
    await expect(repo.rescheduleAppointmentTx({ ...move, newSlotId: id('11:00') })).rejects.toThrow(PASSED);
    await expect(repo.updateAppointmentTx({ ...move, slotId: id('11:00') })).rejects.toThrow(PASSED);
    expect(state.calls.some((sql) => sql.includes('UPDATE appointments'))).toBe(false);
  });

  it('still lets an appointment whose own slot has passed be edited', async () => {
    state.currentSlotId = id('11:00');
    await repo.updateAppointmentTx({ appointmentId: 'a-1', userId: 'u-1', isAdmin: true, slotId: id('11:00'), status: 'completed' });
    expect(state.calls.some((sql) => sql.includes('UPDATE appointments'))).toBe(true);
  });
});
