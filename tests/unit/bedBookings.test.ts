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
  return {
    pool: { query, connect: () => Promise.resolve({ query, release: vi.fn() }) },
  };
});

import {
  cancelSchema,
  createBookingInput,
  transferSchema,
  updateBookingSchema,
} from '@/modules/bed_bookings/bed_bookings.schema.js';
import { bedBookingsService } from '@/modules/bed_bookings/bed_bookings.service.js';
import { bedTypesService } from '@/modules/beds/bedCatalog.js';
import { bedSchema } from '@/modules/beds/beds.schema.js';
import { bedsService } from '@/modules/beds/beds.service.js';
import { roomSchema } from '@/modules/rooms/rooms.schema.js';
import { roomsService } from '@/modules/rooms/rooms.service.js';
import { getWardScope, wardDatabaseError } from '@/modules/rooms/wardAccess.js';
import { wardsService } from '@/modules/wards/wards.service.js';

const HOSPITAL = '88888888-8888-4888-8888-888888888888';
const DB_TENANT = '99999999-9999-4999-8999-999999999999';
const TENANT = '11111111-1111-4111-8111-111111111111';
const BRANCH = '22222222-2222-4222-8222-222222222222';
const OTHER_BRANCH = '33333333-3333-4333-8333-333333333333';
const ROOM = '44444444-4444-4444-8444-444444444444';
const BED = '55555555-5555-4555-8555-555555555555';
const OTHER_BED = '56555555-5555-4555-8555-555555555555';
const PATIENT = '66666666-6666-4666-8666-666666666666';
const BOOKING = '77777777-7777-4777-8777-777777777777';
const WARD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BED_TYPE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const scope = {
  tenantId: TENANT,
  branchId: null,
  userId: 'u1',
  userName: 'Nurse Asha',
};

const room = (over: Record<string, unknown> = {}) => ({
  id: ROOM,
  branch_id: BRANCH,
  ward_id: WARD,
  status: 'Active',
  ward_status: 'Active',
  capacity: 4,
  layout_rows: 2,
  layout_columns: 2,
  ...over,
});
const bed = (over: Record<string, unknown> = {}) => ({
  id: BED,
  branch_id: BRANCH,
  room_id: ROOM,
  status: 'Active',
  occupied: false,
  ...over,
});
const booking = (over: Record<string, unknown> = {}) => ({
  id: BOOKING,
  branch_id: BRANCH,
  patient_id: PATIENT,
  room_id: ROOM,
  bed_id: BED,
  admission_date: new Date(0),
  booking_status: 'Active',
  discharge_planned_date: null,
  ...over,
});
const ran = (fragment: string) => db.calls.some(({ sql }) => sql.includes(fragment));
const call = (fragment: string) => db.calls.find(({ sql }) => sql.includes(fragment));

const LOCK_ROOM = 'FOR UPDATE OF r';
const LOCK_BED = 'SELECT d.id, d.branch_id, d.room_id, d.status';
const LOCK_BOOKING = 'SELECT id, branch_id, patient_id, room_id, bed_id';
const GET_BOOKING = 'FROM bed_bookings k';
const ROOM_BEDS = 'AS max_row';

beforeEach(() => {
  db.replies = [];
  db.calls = [];
});

describe('ward scope', () => {
  const request = (role: string) =>
    ({ user: { id: 'u1', email: 'e', role } }) as unknown as Request;
  const who = { userId: 'u1', userName: 'a@x.test' };

  it('reads the tenant from the account, never from the request', async () => {
    db.replies = [['FROM user_accounts', [{ tenant_id: TENANT, username: 'a@x.test' }]]];
    await expect(getWardScope(request('admin'))).resolves.toEqual({
      tenantId: TENANT,
      branchId: null,
      ...who,
    });
  });

  it('limits a staff login to the branch on its profile, and records the name', async () => {
    db.replies = [
      ['FROM user_accounts', [{ tenant_id: TENANT, username: 'a@x.test', display_name: 'Asha K' }]],
      ['FROM hospital_staff', [{ branch_id: BRANCH }]],
    ];
    await expect(getWardScope(request('patient'))).resolves.toEqual({
      tenantId: TENANT,
      branchId: BRANCH,
      userId: 'u1',
      userName: 'Asha K',
    });
  });

  it('gives a system administrator the tenant of the database, not the one on the login', async () => {
    const account = {
      tenant_id: TENANT,
      username: 'a@x.test',
      is_system_admin: true,
    };
    db.replies = [
      ['FROM user_accounts', [account]],
      ['current_database()', [{ id: DB_TENANT }]],
    ];
    await expect(getWardScope(request('admin'))).resolves.toEqual({
      tenantId: DB_TENANT,
      branchId: null,
      ...who,
    });
  });

  it('refuses an account with no tenant', async () => {
    await expect(getWardScope(request('admin'))).rejects.toMatchObject({
      statusCode: 403,
    });
  });
});

describe('validation', () => {
  const validRoom = {
    hospital_id: HOSPITAL,
    branch_id: BRANCH,
    ward_id: WARD,
    room_number: ' 101 ',
    room_type: 'ICU',
    floor: ' ',
    capacity: '4',
    layout_rows: 2,
    layout_columns: 2,
  };

  it('requires a ward, number, type, capacity and layout for a room', () => {
    expect(roomSchema.parse(validRoom)).toMatchObject({
      room_number: '101',
      floor: null,
      capacity: 4,
      status: 'Active',
    });
    for (const field of ['hospital_id', 'ward_id', 'room_type', 'capacity', 'layout_rows']) {
      expect(roomSchema.safeParse({ ...validRoom, [field]: undefined }).success).toBe(false);
    }
    expect(roomSchema.safeParse({ ...validRoom, room_number: ' ' }).success).toBe(false);
    expect(roomSchema.safeParse({ ...validRoom, capacity: 0 }).success).toBe(false);
  });

  it('needs a layout with at least as many positions as the capacity', () => {
    const tooSmall = roomSchema.safeParse({ ...validRoom, capacity: 5 });
    expect(tooSmall.success).toBe(false);
    expect(tooSmall.error?.issues[0]?.message).toContain('rows × columns');
  });

  it('requires a room and a position for a bed, and only takes Active / Inactive', () => {
    expect(
      bedSchema.safeParse({
        bed_number: '1',
        row_position: 1,
        column_position: 1,
      }).success,
    ).toBe(false);
    expect(bedSchema.safeParse({ room_id: ROOM, bed_number: '1' }).success).toBe(false);
    const valid = {
      room_id: ROOM,
      bed_number: '1',
      row_position: 1,
      column_position: 2,
    };
    expect(bedSchema.parse({ ...valid, tag_ids: [WARD, WARD] })).toMatchObject({
      status: 'Active',
      tag_ids: [WARD],
    });
    for (const status of ['Occupied', 'Available', 'Maintenance']) {
      expect(bedSchema.safeParse({ ...valid, status }).success).toBe(false);
    }
  });

  it('takes a room and bed together when editing a booking, and never the branch', () => {
    const parsed = updateBookingSchema.parse({
      admission_date: '2026-12-11T10:00:00+05:30',
      room_id: ROOM,
      bed_id: BED,
      patient_id: PATIENT,
      branch_id: OTHER_BRANCH,
    });
    expect(parsed).toMatchObject({ room_id: ROOM, bed_id: BED, patient_id: PATIENT });
    expect(parsed).not.toHaveProperty('branch_id');
    expect(
      updateBookingSchema.safeParse({ admission_date: '2026-12-11T10:00:00Z', bed_id: BED })
        .success,
    ).toBe(false);
  });

  it('treats the old booking payload as an admission, and lets a request skip the bed', () => {
    const old = {
      patient_id: PATIENT,
      branch_id: BRANCH,
      room_id: ROOM,
      bed_id: BED,
    };
    const admissionDate = { admission_date: '2026-12-11T10:00:00Z' };
    expect(createBookingInput.parse({ ...old, ...admissionDate })).toMatchObject({
      mode: 'admit',
    });
    expect(
      createBookingInput.safeParse({
        ...old,
        room_id: undefined,
        ...admissionDate,
      }).success,
    ).toBe(false);
    expect(
      createBookingInput.parse({
        mode: 'request',
        patient_id: PATIENT,
        branch_id: BRANCH,
        ...admissionDate,
      }),
    ).toMatchObject({ mode: 'request' });
  });

  it('needs a reason to transfer or cancel', () => {
    expect(transferSchema.safeParse({ room_id: ROOM, bed_id: BED, reason: ' ' }).success).toBe(
      false,
    );
    expect(cancelSchema.safeParse({}).success).toBe(false);
  });
});

describe('wards', () => {
  it('cannot be deleted while it has rooms', async () => {
    db.replies = [
      ['FROM wards\n      WHERE id = $1', [{ id: WARD, branch_id: BRANCH, status: 'Active' }]],
      ['AS rooms', [{ rooms: 1, occupied: 0 }]],
    ];
    await expect(wardsService.deleteWard(scope, WARD)).rejects.toThrow('has rooms');
    expect(ran('DELETE FROM wards')).toBe(false);
  });

  it('cannot be made inactive while a bed is occupied', async () => {
    db.replies = [
      ['FROM wards\n      WHERE id = $1', [{ id: WARD, branch_id: BRANCH, status: 'Active' }]],
      ['AS rooms', [{ rooms: 1, occupied: 1 }]],
    ];
    const data = {
      hospital_id: HOSPITAL,
      branch_id: BRANCH,
      ward_name: 'General Ward',
      ward_code: 'GW',
      description: null,
      status: 'Inactive' as const,
    };
    await expect(wardsService.updateWard(scope, WARD, data)).rejects.toThrow('occupied beds');
    expect(ran('UPDATE wards')).toBe(false);
  });
});

describe('rooms', () => {
  const data = roomSchema.parse({
    hospital_id: HOSPITAL,
    branch_id: BRANCH,
    ward_id: WARD,
    room_number: '101',
    room_type: 'ICU',
    capacity: 4,
    layout_rows: 2,
    layout_columns: 2,
  });
  const beds = (over: Record<string, number> = {}) => [
    { total: 2, occupied: 0, max_row: 1, max_column: 2, ...over },
  ];

  it('is only created under an active branch of the selected hospital', async () => {
    await expect(roomsService.createRoom(scope, data)).rejects.toThrow('selected hospital');
    expect(call('FROM hospital_branches')?.params).toEqual([BRANCH, TENANT, null, HOSPITAL]);
    expect(ran('INSERT INTO rooms')).toBe(false);
  });

  it('is only created in an active ward of the branch', async () => {
    db.replies = [
      ['FROM hospital_branches', [{}]],
      ['FROM wards', [{ status: 'Inactive' }]],
    ];
    await expect(roomsService.createRoom(scope, data)).rejects.toThrow('active ward');
    expect(ran('INSERT INTO rooms')).toBe(false);
  });

  it('cannot be made inactive while a bed is occupied', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      [ROOM_BEDS, beds({ occupied: 1 })],
    ];
    await expect(
      roomsService.updateRoom(scope, ROOM, { ...data, status: 'Inactive' }),
    ).rejects.toThrow('occupied beds');
    expect(ran('UPDATE rooms')).toBe(false);
  });

  it('cannot have a capacity below its number of beds', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      [ROOM_BEDS, beds({ total: 3 })],
    ];
    await expect(roomsService.updateRoom(scope, ROOM, { ...data, capacity: 2 })).rejects.toThrow(
      'cannot be less than 3',
    );
    expect(ran('UPDATE rooms')).toBe(false);
  });

  it('cannot shrink its layout past a bed, or at all while a bed is occupied', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      [ROOM_BEDS, beds({ max_column: 2 })],
    ];
    const narrow = { ...data, capacity: 2, layout_rows: 2, layout_columns: 1 };
    await expect(roomsService.updateRoom(scope, ROOM, narrow)).rejects.toThrow('Move it');

    db.replies[1] = [ROOM_BEDS, beds({ total: 1, occupied: 1, max_row: 1, max_column: 1 })];
    await expect(roomsService.updateRoom(scope, ROOM, narrow)).rejects.toThrow(
      'none of its beds are occupied',
    );
    expect(ran('UPDATE rooms')).toBe(false);

    // Growing the layout is always allowed.
    db.replies.push(['AS bed_count', [{ id: ROOM }]]);
    await roomsService.updateRoom(scope, ROOM, { ...data, layout_rows: 3 });
    expect(ran('UPDATE rooms')).toBe(true);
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
  const data = bedSchema.parse({
    room_id: ROOM,
    bed_number: '1',
    row_position: 1,
    column_position: 1,
  });

  it('can only be added to an active room in an active ward', async () => {
    db.replies = [[LOCK_ROOM, [room({ status: 'Inactive' })]]];
    await expect(bedsService.createBed(scope, data)).rejects.toThrow('active room');
    db.replies = [[LOCK_ROOM, [room({ ward_status: 'Inactive' })]]];
    await expect(bedsService.createBed(scope, data)).rejects.toThrow(
      'ward of this room is inactive',
    );
    expect(ran('INSERT INTO beds')).toBe(false);
  });

  it('must fit the room: inside its layout and within its capacity', async () => {
    db.replies = [[LOCK_ROOM, [room()]]];
    await expect(bedsService.createBed(scope, { ...data, row_position: 3 })).rejects.toThrow(
      '2 rows and 2 columns',
    );
    db.replies = [
      [LOCK_ROOM, [room()]],
      ['AS beds FROM beds', [{ beds: 4 }]],
    ];
    await expect(bedsService.createBed(scope, data)).rejects.toThrow('This room is full');
    expect(ran('INSERT INTO beds')).toBe(false);
  });

  it('only takes an active bed type of the hospital', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      ['AS beds FROM beds', [{ beds: 0 }]],
    ];
    await expect(bedsService.createBed(scope, { ...data, bed_type_id: BED_TYPE })).rejects.toThrow(
      'active bed type',
    );
    expect(call('FROM bed_types')?.params).toEqual([BED_TYPE, TENANT]);
  });

  it('cannot be made inactive, moved or deleted while a patient is in it', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed({ occupied: true })]],
    ];
    await expect(
      bedsService.updateBed(scope, BED, { ...data, status: 'Inactive' }),
    ).rejects.toThrow('cannot be made inactive');
    await expect(bedsService.deleteBed(scope, BED)).rejects.toThrow('cannot be deleted');
    db.replies = [
      [LOCK_ROOM, [room({ id: OTHER_BED })]],
      [LOCK_BED, [bed({ occupied: true })]],
    ];
    await expect(bedsService.updateBed(scope, BED, data)).rejects.toThrow('moved to another room');
    expect(ran('UPDATE beds')).toBe(false);
    expect(ran('DELETE FROM beds')).toBe(false);
  });
});

describe('bed types and tags', () => {
  it('cannot delete a bed type that beds use', async () => {
    db.replies = [['FROM bed_types c', [{ id: BED_TYPE, bed_count: 2 }]]];
    await expect(bedTypesService.remove(scope, BED_TYPE)).rejects.toThrow('Mark it Inactive');
    expect(ran('DELETE FROM bed_types')).toBe(false);
  });
});

describe('admission', () => {
  const admit = createBookingInput.parse({
    patient_id: PATIENT,
    branch_id: BRANCH,
    room_id: ROOM,
    bed_id: BED,
    admission_date: '2026-12-11T10:00:00Z',
    admission_type: 'Emergency',
  });
  const freeBed = () =>
    [
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed()]],
      ['SELECT 1 FROM patients', [{}]],
      ['INSERT INTO bed_bookings', [{ id: BOOKING }]],
      [GET_BOOKING, [{ id: BOOKING }]],
    ] as [string, unknown[]][];

  it('admits into the bed through a bed assignment, with history', async () => {
    db.replies = freeBed();
    await expect(bedBookingsService.createBooking(scope, admit)).resolves.toEqual({ id: BOOKING });
    expect(call('INSERT INTO bed_bookings')?.params).toContain('Active');
    expect(call('INSERT INTO bed_assignments')?.params).toEqual(
      expect.arrayContaining([BOOKING, ROOM, BED, 'Nurse Asha']),
    );
    expect(call('INSERT INTO bed_booking_events')?.params).toEqual(
      expect.arrayContaining(['Admitted', 'u1', 'Nurse Asha']),
    );
    // Occupancy comes from the assignment; the bed row is not touched.
    expect(ran('UPDATE beds')).toBe(false);
  });

  it.each([
    ['occupied', { occupied: true }, 'occupied'],
    ['inactive', { status: 'Inactive' }, 'bed is inactive'],
  ])('refuses a bed that is %s', async (_name, over, message) => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed(over)]],
    ];
    await expect(bedBookingsService.createBooking(scope, admit)).rejects.toThrow(message);
    expect(ran('INSERT INTO bed_bookings')).toBe(false);
  });

  it('refuses an inactive room or ward, another branch and a patient out of reach', async () => {
    db.replies = [
      [LOCK_ROOM, [room({ status: 'Inactive' })]],
      [LOCK_BED, [bed()]],
    ];
    await expect(bedBookingsService.createBooking(scope, admit)).rejects.toThrow(
      'room is inactive',
    );
    db.replies[0] = [LOCK_ROOM, [room({ ward_status: 'Inactive' })]];
    await expect(bedBookingsService.createBooking(scope, admit)).rejects.toThrow(
      'ward of this room',
    );
    db.replies[0] = [LOCK_ROOM, [room()]];
    await expect(
      bedBookingsService.createBooking(scope, {
        ...admit,
        branch_id: OTHER_BRANCH,
      }),
    ).rejects.toThrow('selected branch');
    await expect(bedBookingsService.createBooking(scope, admit)).rejects.toThrow('active patient');
    expect(ran('INSERT INTO bed_bookings')).toBe(false);
  });

  it('refuses a patient who already has an open admission', async () => {
    db.replies = [
      ...freeBed(),
      ['SELECT booking_status FROM bed_bookings', [{ booking_status: 'Active' }]],
    ];
    await expect(bedBookingsService.createBooking(scope, admit)).rejects.toThrow(
      'already admitted',
    );
    expect(ran('INSERT INTO bed_bookings')).toBe(false);
  });

  it('adds a request to the To Admit list without taking a bed', async () => {
    const request = createBookingInput.parse({
      mode: 'request',
      patient_id: PATIENT,
      branch_id: BRANCH,
      admission_date: '2026-12-11T10:00:00Z',
    });
    db.replies = [['FROM hospital_branches', [{}]], ...freeBed()];
    await bedBookingsService.createBooking(scope, request);
    expect(call('INSERT INTO bed_bookings')?.params).toContain('Requested');
    expect(ran(LOCK_BED)).toBe(false);
    expect(ran('INSERT INTO bed_assignments')).toBe(false);
    expect(call('INSERT INTO bed_booking_events')?.params).toContain('Requested');
  });

  it('admits a waiting patient only once', async () => {
    db.replies = [
      [LOCK_BOOKING, [booking({ booking_status: 'Requested', room_id: null, bed_id: null })]],
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed()]],
      [GET_BOOKING, [{ id: BOOKING }]],
    ];
    const place = {
      room_id: ROOM,
      bed_id: BED,
      admission_date: '2026-12-11T10:00:00Z',
    };
    await bedBookingsService.admitBooking(scope, BOOKING, place);
    expect(ran(`SET booking_status = 'Active'`)).toBe(true);
    expect(ran('INSERT INTO bed_assignments')).toBe(true);

    db.replies[0] = [LOCK_BOOKING, [booking()]];
    await expect(bedBookingsService.admitBooking(scope, BOOKING, place)).rejects.toThrow(
      'is admitted, so the booking cannot be admitted',
    );
  });
});

describe('editing an admission', () => {
  const details = updateBookingSchema.parse({ admission_date: '2026-12-11T10:00:00Z' });

  it('corrects the recorded bed, keeping the stay, and needs a reason', async () => {
    db.replies = [
      [LOCK_BOOKING, [booking()]],
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed({ id: OTHER_BED })]],
      [GET_BOOKING, [{ id: BOOKING }]],
    ];
    const fix = { ...details, room_id: ROOM, bed_id: OTHER_BED };
    await expect(bedBookingsService.updateBooking(scope, BOOKING, fix)).rejects.toThrow(
      'reason for the bed change',
    );
    expect(ran(LOCK_BED)).toBe(false);

    await bedBookingsService.updateBooking(scope, BOOKING, {
      ...fix,
      bed_change_reason: 'Wrong bed chosen',
    });
    // The open stay is moved, not ended: no transfer, no new assignment.
    expect(call('UPDATE bed_assignments SET room_id')?.params).toEqual([BOOKING, ROOM, OTHER_BED]);
    expect(ran('INSERT INTO bed_assignments')).toBe(false);
    expect(ran(`end_reason = $2`)).toBe(false);
    expect(call('INSERT INTO bed_booking_events')?.params).toEqual(
      expect.arrayContaining(['Edited', BED, OTHER_BED, 'Bed corrected: Wrong bed chosen']),
    );
  });

  it('refuses an occupied bed when correcting the bed', async () => {
    db.replies = [
      [LOCK_BOOKING, [booking()]],
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed({ id: OTHER_BED, occupied: true })]],
    ];
    await expect(
      bedBookingsService.updateBooking(scope, BOOKING, {
        ...details,
        room_id: ROOM,
        bed_id: OTHER_BED,
        bed_change_reason: 'Wrong bed',
      }),
    ).rejects.toThrow('occupied');
    expect(ran('UPDATE bed_bookings')).toBe(false);
  });

  it('admits a waiting patient given a bed while editing', async () => {
    db.replies = [
      [LOCK_BOOKING, [booking({ booking_status: 'Requested', room_id: null, bed_id: null })]],
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed()]],
      [GET_BOOKING, [{ id: BOOKING }]],
    ];
    await bedBookingsService.updateBooking(scope, BOOKING, {
      ...details,
      room_id: ROOM,
      bed_id: BED,
    });
    expect(ran(`SET booking_status = 'Active'`)).toBe(true);
    expect(call('INSERT INTO bed_assignments')?.params).toEqual(
      expect.arrayContaining([BOOKING, ROOM, BED]),
    );
    expect(call('INSERT INTO bed_booking_events')?.params).toContain('Admitted');
  });

  it('corrects the patient only to one without an open admission', async () => {
    const OTHER_PATIENT = '67666666-6666-4666-8666-666666666666';
    db.replies = [
      [LOCK_BOOKING, [booking()]],
      ['SELECT 1 FROM patients', [{}]],
      [GET_BOOKING, [{ id: BOOKING }]],
    ];
    await bedBookingsService.updateBooking(scope, BOOKING, {
      ...details,
      patient_id: OTHER_PATIENT,
    });
    expect(call('SET patient_id')?.params).toEqual([BOOKING, TENANT, OTHER_PATIENT]);
    expect(call('INSERT INTO bed_booking_events')?.params).toContain('Patient corrected');

    db.calls = [];
    db.replies.splice(1, 0, [
      'SELECT booking_status FROM bed_bookings',
      [{ booking_status: 'Requested' }],
    ]);
    await expect(
      bedBookingsService.updateBooking(scope, BOOKING, { ...details, patient_id: OTHER_PATIENT }),
    ).rejects.toThrow('already waiting');
    expect(ran('SET patient_id')).toBe(false);
  });
});

describe('transfer', () => {
  const move = { room_id: ROOM, bed_id: OTHER_BED, reason: 'Needs oxygen' };

  it('closes the old bed, opens the new one and keeps the same admission', async () => {
    db.replies = [
      [LOCK_BOOKING, [booking()]],
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed({ id: OTHER_BED })]],
      [GET_BOOKING, [{ id: BOOKING }]],
    ];
    await bedBookingsService.transferBooking(scope, BOOKING, move);
    expect(call('UPDATE bed_assignments')?.params).toEqual([BOOKING, 'Transfer', 'Nurse Asha']);
    expect(call('INSERT INTO bed_assignments')?.params).toEqual(
      expect.arrayContaining([OTHER_BED, 'Needs oxygen']),
    );
    expect(call('INSERT INTO bed_booking_events')?.params).toEqual(
      expect.arrayContaining(['Transferred', BED, OTHER_BED, 'Needs oxygen']),
    );
    expect(ran('INSERT INTO bed_bookings')).toBe(false);
  });

  it('refuses the same bed, an occupied bed and a patient not in a bed', async () => {
    db.replies = [[LOCK_BOOKING, [booking()]]];
    await expect(
      bedBookingsService.transferBooking(scope, BOOKING, {
        ...move,
        bed_id: BED,
      }),
    ).rejects.toThrow('already in this bed');

    db.replies = [
      [LOCK_BOOKING, [booking()]],
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed({ id: OTHER_BED, occupied: true })]],
    ];
    await expect(bedBookingsService.transferBooking(scope, BOOKING, move)).rejects.toThrow(
      'occupied',
    );

    db.replies = [[LOCK_BOOKING, [booking({ booking_status: 'Discharged' })]]];
    await expect(bedBookingsService.transferBooking(scope, BOOKING, move)).rejects.toThrow(
      'is discharged',
    );
    expect(ran('UPDATE bed_assignments')).toBe(false);
  });
});

describe('discharge', () => {
  const request = { planned_date: '2026-12-20T10:00:00Z', reason: 'Recovered' };

  it('keeps the bed when the discharge is only requested', async () => {
    db.replies = [
      [LOCK_BOOKING, [booking()]],
      [GET_BOOKING, [{ id: BOOKING }]],
    ];
    await bedBookingsService.requestDischarge(scope, BOOKING, request);
    expect(ran(`booking_status = 'DischargeRequested'`)).toBe(true);
    expect(ran('UPDATE bed_assignments')).toBe(false);
  });

  it('needs a request first, then frees the bed when completed', async () => {
    db.replies = [[LOCK_BOOKING, [booking()]]];
    await expect(
      bedBookingsService.dischargeBooking(scope, BOOKING, { notes: null }),
    ).rejects.toThrow('Request the discharge first');
    expect(ran('UPDATE bed_assignments')).toBe(false);

    db.replies = [
      [LOCK_BOOKING, [booking({ booking_status: 'DischargeRequested' })]],
      [GET_BOOKING, [{ id: BOOKING }]],
    ];
    await bedBookingsService.dischargeBooking(scope, BOOKING, {
      notes: 'Stable',
    });
    expect(ran(`booking_status = 'Discharged'`)).toBe(true);
    expect(call('UPDATE bed_assignments')?.params).toEqual([BOOKING, 'Discharge', 'Nurse Asha']);
  });

  it('can be withdrawn, which keeps the patient admitted', async () => {
    db.replies = [
      [LOCK_BOOKING, [booking({ booking_status: 'DischargeRequested' })]],
      [GET_BOOKING, [{ id: BOOKING }]],
    ];
    await bedBookingsService.withdrawDischargeRequest(scope, BOOKING);
    expect(ran(`SET booking_status = 'Active'`)).toBe(true);
    expect(ran('UPDATE bed_assignments')).toBe(false);
  });

  it('is not completed before the admission date', async () => {
    const future = booking({
      booking_status: 'DischargeRequested',
      admission_date: new Date(Date.now() + 1e7),
    });
    db.replies = [[LOCK_BOOKING, [future]]];
    await expect(
      bedBookingsService.dischargeBooking(scope, BOOKING, { notes: null }),
    ).rejects.toThrow('future');
  });
});

describe('cancellation', () => {
  it('cancels a waiting request with its reason', async () => {
    db.replies = [
      [LOCK_BOOKING, [booking({ booking_status: 'Requested', room_id: null, bed_id: null })]],
      [GET_BOOKING, [{ id: BOOKING }]],
    ];
    await bedBookingsService.cancelBooking(scope, BOOKING, 'Went to another hospital');
    expect(call(`booking_status = 'Cancelled'`)?.params).toContain('Went to another hospital');
    expect(ran('UPDATE bed_assignments')).toBe(false);
  });

  it('does not cancel an admitted or closed booking through the ordinary cancel', async () => {
    db.replies = [[LOCK_BOOKING, [booking()]]];
    await expect(bedBookingsService.cancelBooking(scope, BOOKING, 'x')).rejects.toThrow(
      'already admitted',
    );
    db.replies = [[LOCK_BOOKING, [booking({ booking_status: 'Discharged' })]]];
    await expect(bedBookingsService.cancelBooking(scope, BOOKING, 'x')).rejects.toThrow(
      'is discharged',
    );
    db.replies = [[LOCK_BOOKING, [booking({ booking_status: 'Discharged' })]]];
    await expect(bedBookingsService.cancelAdmission(scope, BOOKING, 'x')).rejects.toThrow(
      'is discharged',
    );
    expect(ran(`booking_status = 'Cancelled'`)).toBe(false);
  });

  it('undoes an admission entered by mistake and frees the bed', async () => {
    db.replies = [
      [LOCK_BOOKING, [booking()]],
      [GET_BOOKING, [{ id: BOOKING }]],
    ];
    await bedBookingsService.cancelAdmission(scope, BOOKING, 'Wrong patient');
    expect(ran(`booking_status = 'Cancelled'`)).toBe(true);
    expect(call('UPDATE bed_assignments')?.params).toEqual([BOOKING, 'Cancel', 'Nurse Asha']);
  });
});

describe('database guards', () => {
  it.each([
    ['uq_bed_bookings_active_bed', 'This bed has just been booked for another patient.'],
    ['uq_bed_assignments_open_bed', 'This bed has just been booked for another patient.'],
    [
      'uq_bed_bookings_open_patient',
      'This patient already has an open admission. Transfer or discharge them instead.',
    ],
  ])('reports a lost race on %s clearly', (constraint, message) => {
    const error = wardDatabaseError(Object.assign(new Error(), { code: '23505', constraint }));
    expect(error).toMatchObject({ statusCode: 409, message });
  });
});
