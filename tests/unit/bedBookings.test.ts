import type { Request } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  /** Replies by the first matching SQL fragment; anything else returns no rows. */
  replies: [] as [fragment: string, rows: unknown[]][],
  calls: [] as { sql: string; params: unknown[] }[],
}));

vi.mock('@/db/pool.js', () => {
  const query = vi.fn((sql: string, params: unknown[] = []) => {
    db.calls.push({ sql, params });
    const rows = db.replies.find(([fragment]) => sql.includes(fragment))?.[1] ?? [];
    return Promise.resolve({ rows, rowCount: rows.length });
  });
  return { pool: { query, connect: () => Promise.resolve({ query, release: vi.fn() }) } };
});

import {
  createBookingSchema,
  updateBookingSchema,
} from '@/modules/bed_bookings/bed_bookings.schema.js';
import { bedBookingsService } from '@/modules/bed_bookings/bed_bookings.service.js';
import { bedSchema } from '@/modules/beds/beds.schema.js';
import { bedsService } from '@/modules/beds/beds.service.js';
import { roomSchema } from '@/modules/rooms/rooms.schema.js';
import { roomsService } from '@/modules/rooms/rooms.service.js';
import { getWardScope, wardDatabaseError } from '@/modules/rooms/wardAccess.js';

const HOSPITAL = '88888888-8888-4888-8888-888888888888';
const DB_TENANT = '99999999-9999-4999-8999-999999999999';
const TENANT = '11111111-1111-4111-8111-111111111111';
const BRANCH = '22222222-2222-4222-8222-222222222222';
const OTHER_BRANCH = '33333333-3333-4333-8333-333333333333';
const ROOM = '44444444-4444-4444-8444-444444444444';
const BED = '55555555-5555-4555-8555-555555555555';
const PATIENT = '66666666-6666-4666-8666-666666666666';
const BOOKING = '77777777-7777-4777-8777-777777777777';
const scope = { tenantId: TENANT, branchId: null };

const room = (status = 'Active') => ({ id: ROOM, branch_id: BRANCH, status });
const bed = (status = 'Available') => ({ id: BED, branch_id: BRANCH, room_id: ROOM, status });
const ran = (fragment: string) => db.calls.some(({ sql }) => sql.includes(fragment));

const LOCK_ROOM = 'SELECT id, branch_id, status FROM rooms';
const LOCK_BED = 'SELECT id, branch_id, room_id, status FROM beds';
const LOCK_BOOKING = 'SELECT bed_id, admission_date, booking_status FROM bed_bookings';

beforeEach(() => {
  db.replies = [];
  db.calls = [];
});

describe('ward scope', () => {
  const request = (role: string) => ({ user: { id: 'u1', email: 'e', role } }) as unknown as Request;

  it('reads the tenant from the account, never from the request', async () => {
    db.replies = [['FROM user_accounts', [{ tenant_id: TENANT, username: 'a@x.test' }]]];
    await expect(getWardScope(request('admin'))).resolves.toEqual(scope);
  });

  it('limits a staff login to the branch on its profile', async () => {
    db.replies = [
      ['FROM user_accounts', [{ tenant_id: TENANT, username: 'a@x.test' }]],
      ['FROM hospital_staff', [{ branch_id: BRANCH }]],
    ];
    await expect(getWardScope(request('patient'))).resolves.toEqual({
      tenantId: TENANT,
      branchId: BRANCH,
    });
  });

  it('gives a system administrator the tenant of the database, not the one on the login', async () => {
    const account = { tenant_id: TENANT, username: 'a@x.test', is_system_admin: true };
    db.replies = [
      ['FROM user_accounts', [account]],
      ['current_database()', [{ id: DB_TENANT }]],
    ];
    await expect(getWardScope(request('admin'))).resolves.toEqual({
      tenantId: DB_TENANT,
      branchId: null,
    });
  });

  it('refuses an account with no tenant', async () => {
    await expect(getWardScope(request('admin'))).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('validation', () => {
  it('requires a room number and type, and stores blank text as null', () => {
    const valid = {
      hospital_id: HOSPITAL,
      branch_id: BRANCH,
      room_number: ' 101 ',
      room_type: 'ICU',
      floor: ' ',
    };
    expect(roomSchema.parse(valid)).toMatchObject({
      room_number: '101',
      floor: null,
      status: 'Active',
    });
    expect(roomSchema.safeParse({ ...valid, hospital_id: undefined }).success).toBe(false);
    expect(roomSchema.safeParse({ ...valid, room_number: ' ' }).success).toBe(false);
    expect(roomSchema.safeParse({ ...valid, room_type: undefined }).success).toBe(false);
  });

  it('requires a room for a bed', () => {
    expect(bedSchema.safeParse({ bed_number: '1' }).success).toBe(false);
  });

  it('does not accept a changed patient or bed when editing a booking', () => {
    const parsed = updateBookingSchema.parse({
      admission_date: '2026-12-11T10:00:00+05:30',
      bed_id: BED,
      patient_id: PATIENT,
    });
    expect(parsed).toEqual({ admission_date: '2026-12-11T10:00:00+05:30', remarks: null });
  });
});

describe('rooms', () => {
  const data = roomSchema.parse({
    hospital_id: HOSPITAL,
    branch_id: BRANCH,
    room_number: '101',
    room_type: 'ICU',
  });

  it('is only created under an active branch of the selected hospital', async () => {
    await expect(roomsService.createRoom(scope, data)).rejects.toThrow('selected hospital');
    expect(db.calls.find((c) => c.sql.includes('FROM hospital_branches'))?.params).toEqual([
      BRANCH,
      TENANT,
      null,
      HOSPITAL,
    ]);
    expect(ran('INSERT INTO rooms')).toBe(false);
  });

  it('cannot be made inactive while a bed is occupied', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      ['AS occupied', [{ total: 2, occupied: 1 }]],
    ];
    await expect(
      roomsService.updateRoom(scope, ROOM, { ...data, status: 'Inactive' }),
    ).rejects.toThrow('occupied beds');
    expect(ran('UPDATE rooms')).toBe(false);
  });

  it('cannot be deleted while it has beds', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      ['SELECT 1 FROM beds', [{}]],
    ];
    await expect(roomsService.deleteRoom(scope, ROOM)).rejects.toThrow('This room has beds');
    expect(ran('DELETE FROM rooms')).toBe(false);
  });
});

describe('beds', () => {
  const data = bedSchema.parse({ room_id: ROOM, bed_number: '1' });

  it('can only be added to an active room', async () => {
    db.replies = [[LOCK_ROOM, [room('Inactive')]]];
    await expect(bedsService.createBed(scope, data)).rejects.toThrow('active room');
  });

  it('cannot be set to Occupied by hand', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed()]],
    ];
    const occupied = { ...data, status: 'Occupied' as const };
    await expect(bedsService.createBed(scope, occupied)).rejects.toThrow('only when it is booked');
    await expect(bedsService.updateBed(scope, BED, occupied)).rejects.toThrow(
      'only when it is booked',
    );
  });

  it('cannot leave Occupied by hand, or be deleted while occupied', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed('Occupied')]],
    ];
    await expect(bedsService.updateBed(scope, BED, data)).rejects.toThrow('This bed is occupied');
    await expect(bedsService.deleteBed(scope, BED)).rejects.toThrow('This bed is occupied');
    expect(ran('UPDATE beds')).toBe(false);
    expect(ran('DELETE FROM beds')).toBe(false);
  });
});

describe('bookings', () => {
  const data = createBookingSchema.parse({
    patient_id: PATIENT,
    branch_id: BRANCH,
    room_id: ROOM,
    bed_id: BED,
    admission_date: '2026-12-11T10:00:00Z',
  });

  it('occupies the bed', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed()]],
      ['SELECT 1 FROM patients', [{}]],
      ['INSERT INTO bed_bookings', [{ id: BOOKING }]],
      ['FROM bed_bookings k', [{ id: BOOKING }]],
    ];
    await expect(bedBookingsService.createBooking(scope, data)).resolves.toEqual({ id: BOOKING });
    expect(ran(`SET status = 'Occupied'`)).toBe(true);
  });

  it.each(['Occupied', 'Maintenance', 'Inactive'])('refuses a bed that is %s', async (status) => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed(status)]],
    ];
    await expect(bedBookingsService.createBooking(scope, data)).rejects.toThrow('not available');
    expect(ran('INSERT INTO bed_bookings')).toBe(false);
  });

  it('refuses an inactive room, another branch and a patient out of reach', async () => {
    db.replies = [
      [LOCK_ROOM, [room('Inactive')]],
      [LOCK_BED, [bed()]],
    ];
    await expect(bedBookingsService.createBooking(scope, data)).rejects.toThrow('room is inactive');
    await expect(
      bedBookingsService.createBooking(scope, { ...data, branch_id: OTHER_BRANCH }),
    ).rejects.toThrow('selected branch');
    db.replies[0] = [LOCK_ROOM, [room()]];
    await expect(bedBookingsService.createBooking(scope, data)).rejects.toThrow('active patient');
    expect(ran('INSERT INTO bed_bookings')).toBe(false);
  });

  it('frees the bed on discharge and on cancel', async () => {
    const active = { bed_id: BED, admission_date: new Date(0), booking_status: 'Active' };
    db.replies = [
      [LOCK_BOOKING, [active]],
      ['FROM bed_bookings k', [{ id: BOOKING }]],
    ];
    await bedBookingsService.dischargeBooking(scope, BOOKING);
    expect(ran(`booking_status = 'Discharged'`)).toBe(true);
    expect(ran('UPDATE beds d')).toBe(true);

    db.calls = [];
    await bedBookingsService.cancelBooking(scope, BOOKING);
    expect(ran(`booking_status = 'Cancelled'`)).toBe(true);
    expect(ran('UPDATE beds d')).toBe(true);
  });

  it('does not close a booking twice, or discharge before admission', async () => {
    const closed = { bed_id: BED, admission_date: new Date(0), booking_status: 'Discharged' };
    db.replies = [[LOCK_BOOKING, [closed]]];
    await expect(bedBookingsService.cancelBooking(scope, BOOKING)).rejects.toThrow(
      'already discharged',
    );
    const future = { ...closed, admission_date: new Date(Date.now() + 1e7), booking_status: 'Active' };
    db.replies = [[LOCK_BOOKING, [future]]];
    await expect(bedBookingsService.dischargeBooking(scope, BOOKING)).rejects.toThrow('future');
    expect(ran('UPDATE beds d')).toBe(false);
  });

  it('reports a lost race on the same bed clearly', () => {
    const error = wardDatabaseError(
      Object.assign(new Error(), { code: '23505', constraint: 'uq_bed_bookings_active_bed' }),
    );
    expect(error).toMatchObject({
      statusCode: 409,
      message: 'This bed has just been booked for another patient.',
    });
  });
});
