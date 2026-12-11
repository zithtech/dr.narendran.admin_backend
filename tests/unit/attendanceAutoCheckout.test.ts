import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * In-memory stand-in for the attendance tables, so the real service functions
 * (punch, getTodayStatus, getMyHistory, closeStaleOpenSessions) run end to end
 * across several days.
 */
const store = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Rec = any;
  const state = {
    records: [] as Rec[],
    punches: [] as Rec[],
    requests: [] as Rec[],
    shift: { id: 'shift-1', start_time: '09:00:00', end_time: '17:00:00', grace_period_minutes: 15 } as Rec | null,
    seq: 0,
    /** Runs when the attendance lock is acquired: stands in for a change committed by someone else while waiting. */
    onLock: null as (() => void) | null,
  };
  const nextId = (p: string) => `${p}-${++state.seq}`;
  // Records carry their own shift snapshot (as the real query reads it).
  const withShift = (r: Rec) => ({
    ...r,
    shift_start: r.shift_start_time ?? null,
    shift_end: r.shift_end_time ?? null,
  });
  return { state, nextId, withShift };
});

vi.mock('@/db/pool.js', () => ({ pool: { query: vi.fn(), connect: vi.fn() } }));

// The shift comes from the centralized Shift Management resolver.
vi.mock('@/modules/shifts/shifts.resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/modules/shifts/shifts.resolver.js')>();
  return {
    ...actual,
    resolveShiftForUser: vi.fn(async (_userId: string, date: string) => {
      const shift = store.state.shift;
      if (!shift) return { date, status: 'UNASSIGNED', shift: null, assignment: null, source: null, conflict: false };
      return {
        date,
        status: 'ASSIGNED',
        shift: actual.withTiming({ name: 'Day', code: 'DAY', break_minutes: 0, is_active: true, ...shift } as never),
        assignment: { id: 'asg-1' },
        source: 'WEEKLY',
        conflict: false,
      };
    }),
  };
});

vi.mock('@/modules/attendance/attendance.repository.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/modules/attendance/attendance.repository.js')>();
  const { state, nextId, withShift } = store;
  const sortPunches = (id: string) =>
    state.punches
      .filter((p) => p.attendance_record_id === id)
      .sort((a, b) => new Date(a.punched_at).getTime() - new Date(b.punched_at).getTime());
  return {
    ...actual,
    ensureAttendanceTables: vi.fn(async () => undefined),
    getUserProfile: vi.fn(async (id: string) => ({
      id, name: 'Staff', role: 'STAFF', department: 'OPD', email: 'staff@example.test', userType: 'STAFF',
    })),
    findAttendanceRecord: vi.fn(async (userId: string, date: string) => {
      const r = state.records.find((x) => x.user_id === userId && x.date === date);
      return r ? withShift(r) : null;
    }),
    upsertAttendanceRecord: vi.fn(async (data: any) => {
      let r = state.records.find((x) => x.user_id === data['userId'] && x.date === data['date']);
      if (!r) {
        r = {
          id: nextId('rec'), tenant_id: data['tenant_id'] ?? actual.DEFAULT_TENANT_ID, user_id: data['userId'],
          date: data['date'], check_in_time: null, check_out_time: null, total_working_minutes: 0,
          total_break_minutes: 0, overtime_minutes: 0, status: 'PRESENT', remarks: null, shift_id: null,
        };
        state.records.push(r);
      }
      for (const k of ['shift_id', 'check_in_time', 'check_out_time', 'total_working_minutes',
        'total_break_minutes', 'overtime_minutes', 'status', 'remarks', 'shift_name', 'shift_code',
        'shift_start_time', 'shift_end_time', 'shift_break_minutes', 'shift_grace_minutes', 'shift_status']) {
        if (data[k] !== undefined && data[k] !== null) r[k] = data[k];
      }
      return { ...r };
    }),
    insertPunch: vi.fn(async (recordId: string, type: string, _l: unknown, _ip: unknown, device: unknown,
      _v: unknown, tenantId: string, at?: string) => {
      const p = {
        id: nextId('p'), tenant_id: tenantId, attendance_record_id: recordId, punch_type: type,
        punched_at: at ?? new Date().toISOString(), device_info: device ?? null, verification_status: 'VERIFIED',
      };
      state.punches.push(p);
      return p;
    }),
    withUserAttendanceLock: vi.fn(async (_t: string, _u: string, fn: (db: unknown) => Promise<unknown>) => {
      const hook = state.onLock;
      state.onLock = null;
      hook?.();
      return fn({});
    }),
    lockAttendanceRecord: vi.fn(async (userId: string, date: string) => {
      const r = state.records.find((x) => x.user_id === userId && x.date === date);
      return r ? withShift(r) : null;
    }),
    lockStaleOpenRecord: vi.fn(async (id: string) => {
      const r = state.records.find((x) => x.id === id && x.check_in_time && !x.check_out_time);
      return r ? withShift(r) : null;
    }),
    deletePunches: vi.fn(async (ids: string[]) => {
      state.punches = state.punches.filter((p) => !ids.includes(p.id));
    }),
    findRegularization: vi.fn(async (id: string) => state.requests.find((r) => r.id === id) ?? null),
    updateRegularizationStatus: vi.fn(async (id: string, status: string) =>
      Object.assign(state.requests.find((r) => r.id === id), { status })),
    createRegularizationRequest: vi.fn(async (d: any) => {
      const r = {
        id: nextId('req'), tenant_id: d.tenantId ?? actual.DEFAULT_TENANT_ID, user_id: d.userId, date: d.date,
        requested_check_in: d.requestedCheckIn, requested_check_out: d.requestedCheckOut, reason: d.reason, status: 'PENDING',
      };
      state.requests.push(r);
      return r;
    }),
    clearPunchesForRecord: vi.fn(async (id: string) => {
      state.punches = state.punches.filter((p) => p.attendance_record_id !== id);
    }),
    getPunchesForRecord: vi.fn(async (id: string) => sortPunches(id)),
    getUserAttendanceHistory: vi.fn(async (userId: string, start: string, end: string) =>
      state.records
        .filter((r) => r.user_id === userId && r.date >= start && r.date <= end)
        .sort((a, b) => (a.date < b.date ? 1 : -1))
        .map((r) => ({ ...withShift(r), punches: sortPunches(r.id) }))),
    // Same filter as the SQL: before today, checked in, not checked out.
    findStaleOpenRecords: vi.fn(async (beforeDate: string, userId?: string) =>
      state.records
        .filter((r) => r.date < beforeDate && r.check_in_time && !r.check_out_time && (!userId || r.user_id === userId))
        .map((r) => withShift(r))),
    autoCloseAttendanceRecord: vi.fn(async (d: any) => {
      const r = state.records.find((x) => x.id === d['recordId']);
      if (!r || !r.check_in_time || r.check_out_time) return null;
      Object.assign(r, {
        check_out_time: d['checkOutAt'], total_working_minutes: d['workingMinutes'],
        total_break_minutes: d['breakMinutes'], overtime_minutes: d['overtimeMinutes'],
        remarks: r.remarks ? `${r.remarks}\n${d['remark']}` : d['remark'],
      });
      state.punches.push({
        id: nextId('p'), tenant_id: d['tenantId'], attendance_record_id: r.id, punch_type: 'OUT',
        punched_at: d['checkOutAt'], device_info: actual.AUTO_CHECKOUT_DEVICE, verification_status: 'VERIFIED',
      });
      return { ...r };
    }),
  };
});

import * as service from '@/modules/attendance/attendance.service.js';
import { AUTO_CHECKOUT_DEVICE } from '@/modules/attendance/attendance.repository.js';

const USER = '11111111-1111-1111-1111-111111111111';
/** Wall-clock time in IST (UTC+05:30) as a Date. */
const ist = (date: string, time: string) => new Date(`${date}T${time}+05:30`);
const at = (d: Date) => vi.setSystemTime(d);
const recordOn = (date: string) => store.state.records.find((r) => r.user_id === USER && r.date === date);
const punchesOf = (id: string) =>
  store.state.punches.filter((p) => p.attendance_record_id === id).map((p) => p.punch_type);

const punch = (punchType: 'IN' | 'OUT' | 'BREAK_START' | 'BREAK_END') =>
  service.punch({ userId: USER, userType: 'STAFF', punchType });

describe('Attendance: sessions never stay open across days', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    store.state.records = [];
    store.state.punches = [];
    store.state.onLock = null;
    store.state.shift = { id: 'shift-1', start_time: '09:00:00', end_time: '17:00:00', grace_period_minutes: 15 };
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('1. normal check-in and check-out on the same day is unchanged', async () => {
    at(ist('2026-12-07', '09:00:00'));
    await punch('IN');
    at(ist('2026-12-07', '17:30:00'));
    const res = await punch('OUT');

    expect(res.record.date).toBe('2026-12-07');
    expect(res.record.total_working_minutes).toBe(510);
    expect(res.record.check_out_time).toBe(ist('2026-12-07', '17:30:00').toISOString());
    expect(res.record.remarks).toBeNull();
    expect(punchesOf(res.record.id)).toEqual(['IN', 'OUT']);
  });

  it('2. check-in without check-out is closed at the end of that working day', async () => {
    at(ist('2026-12-07', '09:00:00'));
    await punch('IN');

    // Still the same day: the session stays open and is not touched.
    at(ist('2026-12-07', '20:00:00'));
    let status = await service.getTodayStatus(USER);
    expect(status.isCheckedIn).toBe(true);
    expect(recordOn('2026-12-07')?.check_out_time).toBeNull();

    // Next morning: yesterday is closed at its shift end (17:00 IST), today is fresh.
    at(ist('2026-12-08', '08:00:00'));
    status = await service.getTodayStatus(USER);
    expect(status.isCheckedIn).toBe(false);
    expect(status.record).toBeNull();
    expect(status.elapsedWorkingMinutes).toBe(0);

    const dec7 = recordOn('2026-12-07')!;
    expect(dec7.check_out_time).toBe(ist('2026-12-07', '17:00:00').toISOString());
    expect(dec7.total_working_minutes).toBe(480);
    expect(dec7.remarks).toBe(service.AUTO_CHECKOUT_REMARK);
    const out = store.state.punches.filter((p) => p.attendance_record_id === dec7.id && p.punch_type === 'OUT');
    expect(out).toHaveLength(1);
    expect(out[0]?.device_info).toBe(AUTO_CHECKOUT_DEVICE);
  });

  it('3. next-day check-in after an incomplete day starts a new, separate session', async () => {
    at(ist('2026-12-07', '09:00:00'));
    await punch('IN');

    at(ist('2026-12-08', '09:05:00'));
    const res = await punch('IN');
    expect(res.record.date).toBe('2026-12-08');
    expect(res.record.id).not.toBe(recordOn('2026-12-07')!.id);
    expect(punchesOf(res.record.id)).toEqual(['IN']);

    at(ist('2026-12-08', '10:05:00'));
    const status = await service.getTodayStatus(USER);
    expect(status.isCheckedIn).toBe(true);
    expect(status.elapsedWorkingMinutes).toBe(60); // only today's hour, nothing carried over
    expect(recordOn('2026-12-07')!.total_working_minutes).toBe(480);
  });

  it('4. several days in a row without check-out are each closed on their own day', async () => {
    for (const day of ['2026-12-07', '2026-12-08', '2026-12-09']) {
      at(ist(day, '10:00:00'));
      await punch('IN');
    }
    at(ist('2026-12-10', '07:00:00'));
    await service.getTodayStatus(USER);

    for (const day of ['2026-12-07', '2026-12-08', '2026-12-09']) {
      const r = recordOn(day)!;
      expect(r.check_out_time).toBe(ist(day, '17:00:00').toISOString());
      expect(r.total_working_minutes).toBe(420); // 10:00-17:00 that day only
      expect(punchesOf(r.id)).toEqual(['IN', 'OUT']);
    }
    expect(store.state.records).toHaveLength(3); // no duplicate records
  });

  it('5. history and totals use the closed hours of each day', async () => {
    at(ist('2026-12-07', '09:00:00'));
    await punch('IN');
    at(ist('2026-12-07', '13:00:00'));
    await punch('OUT'); // 240 min, normal check-out
    at(ist('2026-12-08', '09:00:00'));
    await punch('IN'); // forgotten check-out

    at(ist('2026-12-09', '09:30:00'));
    const { history, kpis } = await service.getMyHistory(USER, '2026-12-01', '2026-12-31');
    const byDate = Object.fromEntries(history.map((h) => [h.date, h]));
    expect(byDate['2026-12-07']?.total_working_minutes).toBe(240);
    expect(byDate['2026-12-08']?.total_working_minutes).toBe(480);
    expect(byDate['2026-12-08']?.check_out_time).toBe(ist('2026-12-08', '17:00:00').toISOString());
    expect(kpis.totalHoursWorked).toBe(12);
  });

  it('6. records that were already checked out are never changed', async () => {
    at(ist('2026-12-07', '09:00:00'));
    await punch('IN');
    at(ist('2026-12-07', '18:10:00'));
    await punch('OUT');
    const before = { ...recordOn('2026-12-07')! };
    const punchCount = store.state.punches.length;

    at(ist('2026-12-09', '09:00:00'));
    expect(await service.closeStaleOpenSessions()).toBe(0);
    expect(recordOn('2026-12-07')).toEqual(before);
    expect(store.state.punches).toHaveLength(punchCount);
  });

  it('after clocking out, the same day cannot be clocked in again (shift completed)', async () => {
    at(ist('2026-12-07', '09:00:00'));
    await punch('IN');
    at(ist('2026-12-07', '17:00:00'));
    await punch('OUT');
    const done = { ...recordOn('2026-12-07')! };

    at(ist('2026-12-07', '17:30:00'));
    await expect(punch('IN')).rejects.toThrow(/already completed/i);
    expect(recordOn('2026-12-07')).toEqual(done); // check-in time not overwritten
    expect(punchesOf(done.id)).toEqual(['IN', 'OUT']);

    const status = await service.getTodayStatus(USER);
    expect(status.isCheckedIn).toBe(false);
    expect(status.record?.check_out_time).toBe(ist('2026-12-07', '17:00:00').toISOString());

    // The next day starts normally.
    at(ist('2026-12-08', '09:00:00'));
    await expect(punch('IN')).resolves.toMatchObject({ record: { date: '2026-12-08' } });
  });

  it('running the sweep twice closes a session only once', async () => {
    at(ist('2026-12-07', '09:00:00'));
    await punch('IN');
    at(ist('2026-12-08', '09:00:00'));
    expect(await service.closeStaleOpenSessions()).toBe(1);
    expect(await service.closeStaleOpenSessions()).toBe(0);
    expect(punchesOf(recordOn('2026-12-07')!.id)).toEqual(['IN', 'OUT']);
  });
});

describe('Attendance: changes made while waiting for the lock', () => {
  const addPunch = (recordId: string, punch_type: string, d: Date) =>
    store.state.punches.push({ id: store.nextId('p'), attendance_record_id: recordId, punch_type, punched_at: d.toISOString() });

  beforeEach(() => {
    vi.useFakeTimers();
    store.state.records = [];
    store.state.punches = [];
    store.state.onLock = null;
    store.state.shift = { id: 'shift-1', start_time: '09:00:00', end_time: '17:00:00', grace_period_minutes: 15 };
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('auto check-out counts a break that was saved after the record was found', async () => {
    at(ist('2026-12-07', '09:00:00'));
    await punch('IN');
    const rec = recordOn('2026-12-07')!;
    at(ist('2026-12-08', '09:00:00'));
    store.state.onLock = () => {
      addPunch(rec.id, 'BREAK_START', ist('2026-12-07', '12:00:00'));
      addPunch(rec.id, 'BREAK_END', ist('2026-12-07', '13:00:00'));
    };
    expect(await service.closeStaleOpenSessions()).toBe(1);
    expect(recordOn('2026-12-07')).toMatchObject({ total_working_minutes: 420, total_break_minutes: 60 });
  });

  it('auto check-out uses a check-in time corrected meanwhile', async () => {
    at(ist('2026-12-07', '09:00:00'));
    await punch('IN');
    const rec = recordOn('2026-12-07')!;
    at(ist('2026-12-08', '09:00:00'));
    store.state.onLock = () => {
      rec.check_in_time = ist('2026-12-07', '11:00:00').toISOString();
      store.state.punches = [];
      addPunch(rec.id, 'IN', ist('2026-12-07', '11:00:00'));
    };
    expect(await service.closeStaleOpenSessions()).toBe(1);
    expect(recordOn('2026-12-07')?.total_working_minutes).toBe(360);
  });

  it('auto check-out leaves a record alone when the user checked out first', async () => {
    at(ist('2026-12-07', '09:00:00'));
    await punch('IN');
    const rec = recordOn('2026-12-07')!;
    at(ist('2026-12-08', '09:00:00'));
    store.state.onLock = () => {
      rec.check_out_time = ist('2026-12-07', '16:00:00').toISOString();
      rec.total_working_minutes = 420;
    };
    expect(await service.closeStaleOpenSessions()).toBe(0);
    expect(recordOn('2026-12-07')?.total_working_minutes).toBe(420);
  });

  it.each(['OUT', 'BREAK_START'] as const)('a %s punch is refused when the record was closed meanwhile', async (type) => {
    at(ist('2026-12-07', '09:00:00'));
    await punch('IN');
    const rec = recordOn('2026-12-07')!;
    at(ist('2026-12-07', '12:00:00'));
    store.state.onLock = () => {
      rec.check_out_time = ist('2026-12-07', '11:59:00').toISOString();
    };
    await expect(punch(type)).rejects.toThrow('You have already checked out for today.');
    expect(punchesOf(rec.id)).toEqual(['IN']);
  });

  it('a second check-in sent at the same time is refused', async () => {
    at(ist('2026-12-07', '09:00:00'));
    await punch('IN');
    const first = store.state.records.pop();
    store.state.onLock = () => {
      store.state.records.push(first);
    };
    await expect(punch('IN')).rejects.toThrow(/already checked in/i);
    expect(punchesOf(first.id)).toEqual(['IN']);
  });

  it('a manual entry replaces the punches under the same lock', async () => {
    at(ist('2026-12-07', '09:00:00'));
    await punch('IN');
    await service.createManualEntry('admin-1', {
      userId: USER, userType: 'STAFF', date: '2026-12-07', checkInTime: '2026-12-07T08:00:00', checkOutTime: '2026-12-07T16:00:00',
      status: 'PRESENT', reason: 'Forgot to punch',
    });
    const rec = recordOn('2026-12-07')!;
    expect(rec.total_working_minutes).toBe(480);
    expect(punchesOf(rec.id)).toEqual(['IN', 'OUT']);
  });
});

describe('Attendance: approved corrections', () => {
  const DAY = '2026-12-07';
  const NIGHT = { id: 'shift-2', start_time: '22:00:00', end_time: '06:00:00', grace_period_minutes: 15 };

  beforeEach(() => {
    vi.useFakeTimers();
    store.state.records = [];
    store.state.punches = [];
    store.state.requests = [];
    store.state.onLock = null;
    store.state.shift = { id: 'shift-1', start_time: '09:00:00', end_time: '17:00:00', grace_period_minutes: 15 };
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const submit = (requestedCheckIn: string, requestedCheckOut: string) =>
    service.submitRegularization({
      userId: USER, date: DAY, requestType: 'CORRECTION', requestedCheckIn, requestedCheckOut, reason: 'Wrong time',
    });
  const correct = async (checkIn: string, checkOut: string) => {
    const request = await submit(checkIn, checkOut);
    await service.reviewRegularization(request.id, 'APPROVED', 'admin-1');
    return recordOn(DAY)!;
  };
  const punchAt = async (type: 'IN' | 'OUT' | 'BREAK_START' | 'BREAK_END', time: string, date = DAY) => {
    at(ist(date, time));
    await punch(type);
  };

  it('auto check-out counts from the corrected check-in', async () => {
    await punchAt('IN', '09:00:00');
    const rec = await correct('11:00', '');
    expect(rec.check_out_time).toBeNull();
    at(ist('2026-12-08', '09:00:00'));
    expect(await service.closeStaleOpenSessions()).toBe(1);
    expect(recordOn(DAY)).toMatchObject({ total_working_minutes: 360, overtime_minutes: 0 });
    expect(punchesOf(rec.id)).toEqual(['IN', 'OUT']);
  });

  it('manual check-out counts from the corrected check-in', async () => {
    await punchAt('IN', '09:00:00');
    await correct('11:00', '');
    await punchAt('OUT', '17:00:00');
    expect(recordOn(DAY)?.total_working_minutes).toBe(360);
  });

  it('correcting one side of a finished day recounts the hours and overtime', async () => {
    await punchAt('IN', '09:00:00');
    await punchAt('BREAK_START', '12:00:00');
    await punchAt('BREAK_END', '13:00:00');
    await punchAt('OUT', '17:00:00');
    expect(await correct('', '19:00')).toMatchObject({ total_working_minutes: 540, total_break_minutes: 60, overtime_minutes: 60 });
    expect(await correct('10:00', '')).toMatchObject({ total_working_minutes: 480, total_break_minutes: 60, overtime_minutes: 0 });
  });

  it('replaces the check-out the system wrote', async () => {
    await punchAt('IN', '09:00:00');
    at(ist('2026-12-08', '09:00:00'));
    await service.closeStaleOpenSessions();
    const rec = await correct('', '15:00');
    expect(rec.total_working_minutes).toBe(360);
    expect(punchesOf(rec.id)).toEqual(['IN', 'OUT']);
  });

  it('creates the record and its punches for a day that was never punched', async () => {
    at(ist('2026-12-08', '09:00:00'));
    const rec = await correct('09:00', '17:00');
    expect(rec.total_working_minutes).toBe(480);
    expect(punchesOf(rec.id)).toEqual(['IN', 'OUT']);
  });

  it('refuses a check-out before the check-in, when submitted and when approved', async () => {
    await punchAt('IN', '09:00:00');
    await expect(submit('', '08:00')).rejects.toThrow('Check-out must be after the check-in.');
    const request = await submit('', '10:00');
    recordOn(DAY)!.check_in_time = ist(DAY, '11:00:00').toISOString();
    await expect(service.reviewRegularization(request.id, 'APPROVED', 'admin-1')).rejects.toThrow(/must be after/);
  });

  it('reads an early check-out on a night shift as the next morning', async () => {
    store.state.shift = NIGHT;
    await punchAt('IN', '22:00:00');
    expect((await submit('', '05:30')).requested_check_out).toBe('2026-12-08T05:30+05:30');
  });

  it('a rejected request changes nothing', async () => {
    await punchAt('IN', '09:00:00');
    const request = await submit('11:00', '');
    await service.reviewRegularization(request.id, 'REJECTED', 'admin-1');
    expect(recordOn(DAY)?.check_in_time).toBe(ist(DAY, '09:00:00').toISOString());
  });
});

describe('correctPunches', () => {
  const ms = (time: string) => ist('2026-12-07', time).getTime();
  const p = (punch_type: string, time: string) =>
    ({ id: `${punch_type}-${time}`, punch_type, punched_at: new Date(ms(time)).toISOString() }) as never;
  const minutes = (punches: never[], checkIn: string, checkOut: string) =>
    service.calculatePunchDurations(service.correctPunches(punches, ms(checkIn), ms(checkOut)) as never);

  it('counts only the part of a break that is inside the corrected times', () => {
    const day = [p('IN', '09:00:00'), p('BREAK_START', '10:30:00'), p('BREAK_END', '11:30:00'), p('OUT', '17:00:00')];
    expect(minutes(day, '11:00:00', '17:00:00')).toMatchObject({ liveWorkingMinutes: 330, completedBreakMinutes: 30 });
    expect(minutes(day, '09:00:00', '11:00:00')).toMatchObject({ liveWorkingMinutes: 90, completedBreakMinutes: 30 });
    expect(minutes(day, '12:00:00', '17:00:00')).toMatchObject({ liveWorkingMinutes: 300, completedBreakMinutes: 0 });
  });

  it('keeps the original punch when its time did not change', () => {
    const result = service.correctPunches([p('IN', '09:00:00'), p('OUT', '16:00:00')], ms('09:00:00'), ms('17:00:00'));
    expect(result.map((x) => x.id)).toEqual(['IN-09:00:00', undefined]);
  });
});

describe('planAutoCheckout', () => {
  const base = { total_break_minutes: 0, shift_start: '09:00:00', shift_end: '17:00:00' };
  const iso = (d: Date) => d.toISOString();
  const p = (punch_type: string, d: Date) => ({ punch_type, punched_at: iso(d) }) as any;
  const later = ist('2026-12-20', '00:00:00').getTime();

  it('uses the end of the day when the check-in was after the shift ended', () => {
    const inAt = ist('2026-12-07', '17:50:00');
    const plan = service.planAutoCheckout({ ...base, date: '2026-12-07', check_in_time: iso(inAt) }, [p('IN', inAt)], later);
    expect(plan?.checkOutAt).toBe(ist('2026-12-07', '23:59:59').toISOString());
    expect(plan?.workingMinutes).toBe(369);
  });

  it('uses the end of the day when there is no shift', () => {
    const inAt = ist('2026-12-07', '10:00:00');
    const plan = service.planAutoCheckout(
      { ...base, shift_start: null, shift_end: null, date: '2026-12-07', check_in_time: iso(inAt) }, [p('IN', inAt)], later);
    expect(plan?.checkOutAt).toBe(ist('2026-12-07', '23:59:59').toISOString());
    expect(plan?.overtimeMinutes).toBe(0);
  });

  it('ends a break that was still running and does not count it as work', () => {
    const plan = service.planAutoCheckout({ ...base, date: '2026-12-07', check_in_time: iso(ist('2026-12-07', '09:00:00')) }, [
      p('IN', ist('2026-12-07', '09:00:00')),
      p('BREAK_START', ist('2026-12-07', '13:00:00')),
    ], later);
    expect(plan?.checkOutAt).toBe(ist('2026-12-07', '17:00:00').toISOString());
    expect(plan?.workingMinutes).toBe(240);
    expect(plan?.breakMinutes).toBe(240);
  });

  it('keeps a night shift open until it ends the next morning', () => {
    const night = { ...base, shift_start: '22:00:00', shift_end: '06:00:00' };
    const inAt = ist('2026-12-07', '22:00:00');
    const rec = { ...night, date: '2026-12-07', check_in_time: iso(inAt) };
    expect(service.planAutoCheckout(rec, [p('IN', inAt)], ist('2026-12-08', '03:00:00').getTime())).toBeNull();
    // Within the 4h check-out window after the shift end: still open.
    expect(service.planAutoCheckout(rec, [p('IN', inAt)], ist('2026-12-08', '09:00:00').getTime())).toBeNull();
    const plan = service.planAutoCheckout(rec, [p('IN', inAt)], ist('2026-12-08', '10:30:00').getTime());
    expect(plan?.checkOutAt).toBe(ist('2026-12-08', '06:00:00').toISOString());
    expect(plan?.workingMinutes).toBe(480);
    expect(plan?.overtimeMinutes).toBe(0);
  });

  it('a punch inside the night-shift window does not end the window early', () => {
    const inAt = ist('2026-12-07', '22:00:00');
    const rec = { ...base, shift_start: '22:00:00', shift_end: '06:00:00', date: '2026-12-07', check_in_time: iso(inAt) };
    const punches = [p('IN', inAt), p('BREAK_START', ist('2026-12-08', '08:00:00'))];
    // 22:00-06:00 with grace until 10:00, break at 08:00: still open at 08:01 and 09:59.
    expect(service.planAutoCheckout(rec, punches, ist('2026-12-08', '08:01:00').getTime())).toBeNull();
    expect(service.planAutoCheckout(rec, punches, ist('2026-12-08', '09:59:59').getTime())).toBeNull();
    const plan = service.planAutoCheckout(rec, punches, ist('2026-12-08', '10:00:00').getTime());
    expect(plan?.checkOutAt).toBe(ist('2026-12-08', '08:00:00').toISOString());
    expect(plan?.workingMinutes).toBe(600);
  });

  it('dates attendance by IST, not by the server clock', () => {
    // 19:00 UTC on Dec 7 is 00:30 IST on Dec 8.
    expect(service.getAttendanceDateStr(new Date('2026-12-07T19:00:00.000Z'))).toBe('2026-12-08');
    expect(service.getAttendanceDateStr(new Date('2026-12-07T18:00:00.000Z'))).toBe('2026-12-07');
  });
});
