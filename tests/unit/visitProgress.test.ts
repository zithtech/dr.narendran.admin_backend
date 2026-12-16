import { describe, expect, it, vi } from 'vitest';

vi.mock('@/db/pool.js', () => ({ pool: { query: vi.fn(), connect: vi.fn() } }));

import { eventForAction, foldVisitEvents } from '@/modules/appointments/visitProgress.js';

// 2:00 PM on 15 Dec 2026 in India.
const START = '2026-12-15T08:30:00.000Z';
const NOW = new Date('2026-12-15T08:20:00.000Z');
const event = (status: string, changedAt: string, notes: string | null = null) => ({
  status,
  notes,
  changedAt,
});
const CHECK_IN = event('checked_in', '2026-12-15T08:00:00.000Z');
const CONSULTATION = event('in_consultation', '2026-12-15T08:35:00.000Z');
const undo = (at: string) => event('visit_step_undone', at);

describe('foldVisitEvents', () => {
  it('gives the time of each step and takes back the latest one first', () => {
    expect(foldVisitEvents([CHECK_IN, CONSULTATION], START)).toEqual({
      checkedInAt: CHECK_IN.changedAt,
      consultationStartedAt: CONSULTATION.changedAt,
    });
    const once = [CHECK_IN, CONSULTATION, undo('2026-12-15T08:36:00.000Z')];
    expect(foldVisitEvents(once, START)).toEqual({ checkedInAt: CHECK_IN.changedAt });
    expect(foldVisitEvents([...once, undo('2026-12-15T08:37:00.000Z')], START)).toEqual({});
  });

  it('forgets the steps but keeps the note when the visit moves to another day', () => {
    const events = [CHECK_IN, event('staff_note', '2026-12-15T08:01:00.000Z', 'Needs a wheelchair')];
    expect(foldVisitEvents(events, '2026-12-16T08:30:00.000Z')).toEqual({
      staffNote: 'Needs a wheelchair',
    });
  });

  it('uses the latest note, and none once it is cleared', () => {
    const notes = [
      event('staff_note', '2026-12-15T08:01:00.000Z', 'First'),
      event('staff_note', '2026-12-15T08:02:00.000Z', 'Second'),
    ];
    expect(foldVisitEvents(notes, START)).toEqual({ staffNote: 'Second' });
    expect(
      foldVisitEvents([...notes, event('staff_note', '2026-12-15T08:03:00.000Z')], START),
    ).toEqual({});
  });
});

describe('eventForAction', () => {
  const visit = { status: 'rescheduled', scheduledStart: START };
  const checkedIn = { checkedInAt: CHECK_IN.changedAt };

  it('allows each step in turn, and a consultation without a check-in', () => {
    expect(eventForAction('check_in', visit, {}, NOW)).toBe('checked_in');
    expect(eventForAction('start_consultation', visit, checkedIn, NOW)).toBe('in_consultation');
    expect(eventForAction('start_consultation', visit, {}, NOW)).toBe('in_consultation');
    expect(eventForAction('undo', visit, checkedIn, NOW)).toBe('visit_step_undone');
  });

  it('refuses repeated steps, other days and closed appointments', () => {
    expect(() => eventForAction('check_in', visit, checkedIn, NOW)).toThrow(/already checked in/);
    expect(() =>
      eventForAction(
        'check_in',
        visit,
        { consultationStartedAt: CONSULTATION.changedAt },
        NOW,
      ),
    ).toThrow(/already started/);
    expect(() => eventForAction('undo', visit, {}, NOW)).toThrow(/no step/);
    expect(() =>
      eventForAction('check_in', visit, {}, new Date('2026-12-14T08:20:00.000Z')),
    ).toThrow(/on the day/);
    expect(() => eventForAction('check_in', { ...visit, status: 'cancelled' }, {}, NOW)).toThrow(
      /already cancelled/,
    );
  });
});
