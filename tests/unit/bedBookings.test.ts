import type {Request} from 'express';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const db = vi.hoisted(() => ({
  /** Replies by the first matching SQL fragment; anything else returns no rows. */
  replies: [] as [fragment: string, rows: unknown[]][],
  calls: [] as {sql: string; params: unknown[]}[],
}));

vi.mock('@/db/pool.js', () => {
  const reply = (sql: string) =>
    db.replies.find(([fragment]) => sql.includes(fragment))?.[1];
  const query = vi.fn((sql: string, params: unknown[] = []) => {
    db.calls.push({sql, params});
    let rows = reply(sql);
    if (!rows && sql.includes('SELECT ward_id FROM rooms')) {
      // lockRoom finds the ward before locking the room: the same room, unless a test says otherwise.
      rows = (reply('FOR UPDATE OF r') ?? []).map(r => ({
        ward_id: (r as {ward_id: string | null}).ward_id,
      }));
    }
    rows ??= [];
    return Promise.resolve({rows, rowCount: rows.length});
  });
  return {
    pool: {query, connect: () => Promise.resolve({query, release: vi.fn()})},
  };
});

import {
  cancelSchema,
  createBookingInput,
  transferSchema,
  updateBookingSchema,
} from '@/modules/bed_bookings/bed_bookings.schema.js';
import {bedBookingsService} from '@/modules/bed_bookings/bed_bookings.service.js';
import {bedTypesService} from '@/modules/beds/bedCatalog.js';
import {bedSchema} from '@/modules/beds/beds.schema.js';
import {bedsService} from '@/modules/beds/beds.service.js';
import {roomSchema} from '@/modules/rooms/rooms.schema.js';
import {roomsService} from '@/modules/rooms/rooms.service.js';
import {getWardScope, wardDatabaseError} from '@/modules/rooms/wardAccess.js';
import {wardsService} from '@/modules/wards/wards.service.js';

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
const OXYGEN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const VENTILATOR = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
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
  room_type: 'ICU',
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
const ran = (fragment: string) =>
  db.calls.some(({sql}) => sql.includes(fragment));
const call = (fragment: string) =>
  db.calls.find(({sql}) => sql.includes(fragment));

const LOCK_ROOM = 'FOR UPDATE OF r';
const LOCK_BED = 'SELECT d.id, d.branch_id, d.room_id, d.status';
const LOCK_BOOKING = 'SELECT id, branch_id, patient_id, room_id, bed_id';
const GET_BOOKING = 'FROM bed_bookings k';
const ACTIVE_BRANCH = 'SELECT 1 FROM hospital_branches';
const ROOM_BEDS = 'AS max_row';
const PATIENT_CHECK = 'AS same_hospital';
const LOCK_BED_TYPE =
  'SELECT 1 FROM bed_types WHERE id = $1 AND tenant_id = $2 FOR UPDATE';

beforeEach(() => {
  db.replies = [];
  db.calls = [];
});

describe('ward scope', () => {
  const request = (role: string) =>
    ({user: {id: 'u1', email: 'e', role}}) as unknown as Request;
  const who = {userId: 'u1', userName: 'a@x.test'};

  it('reads the tenant from the account, never from the request', async () => {
    db.replies = [
      ['FROM user_accounts', [{tenant_id: TENANT, username: 'a@x.test'}]],
    ];
    await expect(getWardScope(request('admin'))).resolves.toEqual({
      tenantId: TENANT,
      branchId: null,
      ...who,
    });
  });

  it('limits a staff login to the branch on its profile, and records the name', async () => {
    db.replies = [
      [
        'FROM user_accounts',
        [{tenant_id: TENANT, username: 'a@x.test', display_name: 'Asha K'}],
      ],
      ['FROM hospital_staff', [{branch_id: BRANCH}]],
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
      ['current_database()', [{id: DB_TENANT}]],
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
    floor: ' 1st floor ',
    capacity: '4',
    layout_rows: 2,
    layout_columns: 2,
  };

  it('requires a ward, number, type, floor, capacity and layout for a room', () => {
    expect(roomSchema.parse(validRoom)).toMatchObject({
      room_number: '101',
      floor: '1st floor',
      capacity: 4,
      status: 'Active',
    });
    for (const field of [
      'hospital_id',
      'ward_id',
      'room_type',
      'capacity',
      'layout_rows',
    ]) {
      expect(
        roomSchema.safeParse({...validRoom, [field]: undefined}).success,
      ).toBe(false);
    }
    expect(roomSchema.safeParse({...validRoom, room_number: ' '}).success).toBe(
      false,
    );
    expect(roomSchema.safeParse({...validRoom, floor: ' '}).success).toBe(
      false,
    );
    expect(roomSchema.safeParse({...validRoom, floor: undefined}).success).toBe(
      false,
    );
    // A room keeps its description: sent, it is saved; left out, the room keeps its own.
    expect(
      roomSchema.parse({...validRoom, description: ' Old note '}).description,
    ).toBe('Old note');
    expect(roomSchema.parse(validRoom).description).toBeUndefined();
    expect(
      roomSchema.parse({...validRoom, description: ''}).description,
    ).toBeNull();
    expect(roomSchema.safeParse({...validRoom, capacity: 0}).success).toBe(
      false,
    );
  });

  it('needs a layout with exactly one position per bed of the capacity', () => {
    for (const capacity of [3, 5]) {
      const wrong = roomSchema.safeParse({...validRoom, capacity});
      expect(wrong.success).toBe(false);
      expect(wrong.error?.issues[0]?.message).toContain(
        'exactly as many positions',
      );
    }
  });

  it('holds the beds its room type allows', () => {
    const general = {
      ...validRoom,
      room_type: 'General',
      capacity: 8,
      layout_rows: 2,
      layout_columns: 4,
    };
    expect(roomSchema.safeParse(general).success).toBe(true);
    // A private room is one bed on a 1 × 1 layout.
    const privateRoom = {
      ...validRoom,
      room_type: 'Private',
      capacity: 1,
      layout_rows: 1,
      layout_columns: 1,
    };
    expect(roomSchema.safeParse(privateRoom).success).toBe(true);
    const twoBeds = roomSchema.safeParse({
      ...privateRoom,
      capacity: 2,
      layout_columns: 2,
    });
    expect(twoBeds.error?.issues[0]?.message).toBe(
      'A Private room holds exactly 1 bed.',
    );
    const bigIcu = roomSchema.safeParse({
      ...validRoom,
      capacity: 21,
      layout_rows: 3,
      layout_columns: 7,
    });
    expect(bigIcu.error?.issues[0]?.message).toBe(
      'An ICU room holds 1 to 20 beds.',
    );
  });

  it('requires a room and a position for a bed, and only takes Active / Inactive', () => {
    expect(
      bedSchema.safeParse({
        bed_number: '1',
        row_position: 1,
        column_position: 1,
      }).success,
    ).toBe(false);
    expect(bedSchema.safeParse({room_id: ROOM, bed_number: '1'}).success).toBe(
      false,
    );
    const valid = {
      room_id: ROOM,
      bed_number: '1',
      row_position: 1,
      column_position: 2,
    };
    expect(bedSchema.parse({...valid, tag_ids: [WARD, WARD]})).toMatchObject({
      status: 'Active',
      tag_ids: [WARD],
    });
    for (const status of ['Occupied', 'Available', 'Maintenance']) {
      expect(bedSchema.safeParse({...valid, status}).success).toBe(false);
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
    expect(parsed).toMatchObject({
      room_id: ROOM,
      bed_id: BED,
      patient_id: PATIENT,
    });
    expect(parsed).not.toHaveProperty('branch_id');
    expect(
      updateBookingSchema.safeParse({
        admission_date: '2026-12-11T10:00:00Z',
        bed_id: BED,
      }).success,
    ).toBe(false);
  });

  it('treats the old booking payload as an admission, and lets a request skip the bed', () => {
    const old = {
      patient_id: PATIENT,
      branch_id: BRANCH,
      room_id: ROOM,
      bed_id: BED,
    };
    const admissionDate = {admission_date: '2026-12-11T10:00:00Z'};
    expect(createBookingInput.parse({...old, ...admissionDate})).toMatchObject({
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
    ).toMatchObject({mode: 'request'});
  });

  it('takes an admission date range whose To is not before its From', () => {
    const base = {
      mode: 'request',
      patient_id: PATIENT,
      branch_id: BRANCH,
      admission_date: '2026-12-11T10:00:00Z',
    };
    expect(
      createBookingInput.parse({
        ...base,
        discharge_planned_date: '2026-12-14T18:29:59Z',
      }),
    ).toMatchObject({discharge_planned_date: '2026-12-14T18:29:59Z'});
    const early = createBookingInput.safeParse({
      ...base,
      discharge_planned_date: '2026-12-10T10:00:00Z',
    });
    expect(early.error?.issues[0]).toMatchObject({
      path: ['discharge_planned_date'],
      message: 'The To date cannot be earlier than the From date',
    });
    expect(
      updateBookingSchema.safeParse({
        admission_date: '2026-12-11T10:00:00Z',
        discharge_planned_date: '2026-12-10T10:00:00Z',
      }).success,
    ).toBe(false);
  });

  it('needs a reason to transfer or cancel', () => {
    expect(
      transferSchema.safeParse({room_id: ROOM, bed_id: BED, reason: ' '})
        .success,
    ).toBe(false);
    expect(cancelSchema.safeParse({}).success).toBe(false);
  });
});

describe('wards', () => {
  it('cannot be deleted while it has rooms', async () => {
    db.replies = [
      [
        'FROM wards\n      WHERE id = $1',
        [{id: WARD, branch_id: BRANCH, status: 'Active'}],
      ],
      ['AS rooms', [{rooms: 1, occupied: 0}]],
    ];
    await expect(wardsService.deleteWard(scope, WARD)).rejects.toThrow(
      'has rooms',
    );
    expect(ran('DELETE FROM wards')).toBe(false);
  });

  it('cannot be made inactive while a bed is occupied', async () => {
    db.replies = [
      [
        'FROM wards\n      WHERE id = $1',
        [{id: WARD, branch_id: BRANCH, status: 'Active'}],
      ],
      ['AS rooms', [{rooms: 1, occupied: 1}]],
    ];
    const data = {
      hospital_id: HOSPITAL,
      branch_id: BRANCH,
      ward_name: 'General Ward',
      ward_code: 'GW',
      description: null,
      status: 'Inactive' as const,
    };
    await expect(wardsService.updateWard(scope, WARD, data)).rejects.toThrow(
      'occupied beds',
    );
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
    floor: 'Ground',
    capacity: 4,
    layout_rows: 2,
    layout_columns: 2,
  });
  const beds = (over: Record<string, number> = {}) => [
    {total: 2, occupied: 0, max_row: 1, max_column: 2, ...over},
  ];

  it('is only created under an active branch of the selected hospital', async () => {
    await expect(roomsService.createRoom(scope, data)).rejects.toThrow(
      'selected hospital',
    );
    expect(call('FROM hospital_branches')?.params).toEqual([
      BRANCH,
      TENANT,
      null,
      HOSPITAL,
    ]);
    expect(ran('INSERT INTO rooms')).toBe(false);
  });

  it('is only created in an active ward of the branch', async () => {
    db.replies = [
      ['FROM hospital_branches', [{}]],
      ['FROM wards', [{status: 'Inactive'}]],
    ];
    await expect(roomsService.createRoom(scope, data)).rejects.toThrow(
      'active ward',
    );
    expect(ran('INSERT INTO rooms')).toBe(false);
  });

  it('is locked after its ward, as everywhere: ward, then room, then bed', async () => {
    db.replies = [
      [ACTIVE_BRANCH, [{}]],
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed()]],
      [PATIENT_CHECK, [{same_hospital: true}]],
      ['INSERT INTO bed_bookings', [{id: BOOKING}]],
      [GET_BOOKING, [{id: BOOKING}]],
    ];
    await bedBookingsService.createBooking(
      scope,
      createBookingInput.parse({
        patient_id: PATIENT,
        branch_id: BRANCH,
        room_id: ROOM,
        bed_id: BED,
        admission_date: '2026-12-11T10:00:00Z',
        admission_type: 'Emergency',
      }),
    );
    const order = db.calls.map(({sql}) => sql);
    const ward = order.findIndex(sql =>
      sql.includes('FROM wards WHERE id = $1 FOR SHARE'),
    );
    const roomLock = order.findIndex(sql => sql.includes(LOCK_ROOM));
    const bedLock = order.findIndex(sql => sql.includes(LOCK_BED));
    expect(db.calls[ward]?.params).toEqual([WARD]);
    expect(ward).toBeGreaterThan(-1);
    expect(roomLock).toBeGreaterThan(ward);
    expect(bedLock).toBeGreaterThan(roomLock);
  });

  it('locks the ward a room moves to, then the room', async () => {
    const OTHER_WARD = 'abaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    db.replies = [
      [LOCK_ROOM, [room()]],
      [ROOM_BEDS, beds()],
      ['SELECT status FROM wards', [{status: 'Active'}]],
      [GET_BOOKING, [{id: BOOKING}]],
    ];
    await roomsService
      .updateRoom(scope, ROOM, {...data, ward_id: OTHER_WARD})
      .catch(() => undefined);
    const order = db.calls.map(({sql}) => sql);
    const target = db.calls.findIndex(
      ({sql, params}) => sql.includes('FOR SHARE') && params[0] === OTHER_WARD,
    );
    expect(target).toBeGreaterThan(-1);
    expect(order.findIndex(sql => sql.includes(LOCK_ROOM))).toBeGreaterThan(
      target,
    );
    expect(ran('UPDATE rooms')).toBe(true);
  });

  it("returns a room's description and keeps it when an update leaves it out", async () => {
    await roomsService.listRooms(scope, {});
    expect(call('FROM rooms r')?.sql).toContain('r.description');

    db.calls = [];
    db.replies = [
      [LOCK_ROOM, [room()]],
      [ROOM_BEDS, beds()],
    ];
    await roomsService.updateRoom(scope, ROOM, data).catch(() => undefined);
    const update = call('UPDATE rooms');
    expect(update?.sql).toContain(
      'CASE WHEN $13::boolean THEN description ELSE $14 END',
    );
    expect(update?.params.slice(-2)).toEqual([true, null]);

    db.calls = [];
    await roomsService
      .updateRoom(scope, ROOM, {...data, description: 'East wing'})
      .catch(() => undefined);
    expect(call('UPDATE rooms')?.params.slice(-2)).toEqual([
      false,
      'East wing',
    ]);
  });

  it('cannot be made inactive while a bed is occupied', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      [ROOM_BEDS, beds({occupied: 1})],
    ];
    await expect(
      roomsService.updateRoom(scope, ROOM, {...data, status: 'Inactive'}),
    ).rejects.toThrow('occupied beds');
    expect(ran('UPDATE rooms')).toBe(false);
  });

  it('cannot have a capacity below its number of beds', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      [ROOM_BEDS, beds({total: 3})],
    ];
    await expect(
      roomsService.updateRoom(scope, ROOM, {...data, capacity: 2}),
    ).rejects.toThrow('cannot be less than 3');
    expect(ran('UPDATE rooms')).toBe(false);
  });

  it('cannot shrink its layout past a bed, occupied or not', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      [ROOM_BEDS, beds({max_column: 2})],
    ];
    const narrow = {...data, capacity: 2, layout_rows: 2, layout_columns: 1};
    await expect(roomsService.updateRoom(scope, ROOM, narrow)).rejects.toThrow(
      'Move it',
    );

    expect(ran('UPDATE rooms')).toBe(false);

    // A smaller room is fine while every bed, occupied too, still fits.
    db.replies[1] = [
      ROOM_BEDS,
      beds({total: 1, occupied: 1, max_row: 1, max_column: 1}),
    ];
    db.replies.push(['AS bed_count', [{id: ROOM}]]);
    await roomsService.updateRoom(scope, ROOM, narrow);
    expect(ran('UPDATE rooms')).toBe(true);
  });

  it("cannot change to a room type its beds' types are not used in", async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      [ROOM_BEDS, beds()],
      ['NOT ($2 = ANY(t.room_types))', [{name: 'ICU', beds: 2}]],
    ];
    await expect(
      roomsService.updateRoom(scope, ROOM, {...data, room_type: 'General'}),
    ).rejects.toThrow('not used in General rooms (2 ICU)');
    expect(call('NOT ($2 = ANY(t.room_types))')?.params).toEqual([
      ROOM,
      'General',
    ]);
    expect(ran('UPDATE rooms')).toBe(false);
  });

  it('cannot be deleted while it has beds', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      ['SELECT 1 FROM beds', [{}]],
    ];
    await expect(roomsService.deleteRoom(scope, ROOM)).rejects.toThrow(
      'This room has beds',
    );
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
    db.replies = [[LOCK_ROOM, [room({status: 'Inactive'})]]];
    await expect(bedsService.createBed(scope, data)).rejects.toThrow(
      'active room',
    );
    db.replies = [[LOCK_ROOM, [room({ward_status: 'Inactive'})]]];
    await expect(bedsService.createBed(scope, data)).rejects.toThrow(
      'ward of this room is inactive',
    );
    expect(ran('INSERT INTO beds')).toBe(false);
  });

  it('must fit the room: inside its layout and within its capacity', async () => {
    db.replies = [[LOCK_ROOM, [room()]]];
    await expect(
      bedsService.createBed(scope, {...data, row_position: 3}),
    ).rejects.toThrow('2 rows and 2 columns');
    db.replies = [
      [LOCK_ROOM, [room()]],
      ['AS beds FROM beds', [{beds: 4}]],
    ];
    await expect(bedsService.createBed(scope, data)).rejects.toThrow(
      'This room is full',
    );
    expect(ran('INSERT INTO beds')).toBe(false);
  });

  it('only takes an active bed type of the hospital', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      ['AS beds FROM beds', [{beds: 0}]],
    ];
    await expect(
      bedsService.createBed(scope, {...data, bed_type_id: BED_TYPE}),
    ).rejects.toThrow('active bed type');
    expect(call('FROM bed_types')?.params).toEqual([BED_TYPE, TENANT]);
  });

  const icuType = (over: Record<string, unknown> = {}) => ({
    name: 'ICU',
    status: 'Active',
    room_types: ['ICU'],
    tag_ids: [OXYGEN, VENTILATOR],
    ...over,
  });

  it("only takes a bed type used in the room's type", async () => {
    db.replies = [
      [LOCK_ROOM, [room({room_type: 'General'})]],
      ['AS beds FROM beds', [{beds: 0}]],
      ['FROM bed_types t', [icuType()]],
    ];
    await expect(
      bedsService.createBed(scope, {...data, bed_type_id: BED_TYPE}),
    ).rejects.toThrow('ICU beds are not used in General rooms');
    expect(ran('INSERT INTO beds')).toBe(false);
  });

  it('only takes tags its bed type allows, and none without a type', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      ['AS beds FROM beds', [{beds: 0}]],
      ['FROM bed_types t', [icuType({tag_ids: [OXYGEN]})]],
    ];
    await expect(
      bedsService.createBed(scope, {
        ...data,
        bed_type_id: BED_TYPE,
        tag_ids: [VENTILATOR],
      }),
    ).rejects.toThrow('not used with ICU beds');
    await expect(
      bedsService.createBed(scope, {...data, tag_ids: [OXYGEN]}),
    ).rejects.toThrow('select a bed type before adding bed tags');
    expect(ran('INSERT INTO beds')).toBe(false);

    db.replies.push(
      ['FROM bed_tags', [{n: 1}]],
      ['INSERT INTO beds', [{id: BED}]],
    );
    await bedsService
      .createBed(scope, {...data, bed_type_id: BED_TYPE, tag_ids: [OXYGEN]})
      .catch(() => undefined);
    expect(ran('INSERT INTO beds')).toBe(true);
    expect(call('INSERT INTO bed_tag_links')?.params).toEqual([
      BED,
      [OXYGEN],
      TENANT,
    ]);
  });

  it('cannot be made inactive, moved or deleted while a patient is in it', async () => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed({occupied: true})]],
    ];
    await expect(
      bedsService.updateBed(scope, BED, {...data, status: 'Inactive'}),
    ).rejects.toThrow('cannot be made inactive');
    await expect(bedsService.deleteBed(scope, BED)).rejects.toThrow(
      'cannot be deleted',
    );
    db.replies = [
      [LOCK_ROOM, [room({id: OTHER_BED})]],
      [LOCK_BED, [bed({occupied: true})]],
    ];
    await expect(bedsService.updateBed(scope, BED, data)).rejects.toThrow(
      'moved to another room',
    );
    expect(ran('UPDATE beds')).toBe(false);
    expect(ran('DELETE FROM beds')).toBe(false);
  });
});

describe('bed types and tags', () => {
  it('cannot delete a bed type that beds use', async () => {
    db.replies = [
      [LOCK_BED_TYPE, [{}]],
      ['AS bed_count FROM beds', [{bed_count: 2}]],
    ];
    await expect(bedTypesService.remove(scope, BED_TYPE)).rejects.toThrow(
      'Mark it Inactive',
    );
    expect(ran('DELETE FROM bed_types')).toBe(false);
  });

  it('counts the beds of a bed type under its lock before deleting it', async () => {
    db.replies = [
      [LOCK_BED_TYPE, [{}]],
      ['AS bed_count FROM beds', [{bed_count: 0}]],
    ];
    await bedTypesService.remove(scope, BED_TYPE);
    const order = db.calls.map(({sql}) => sql);
    const lock = order.findIndex(sql => sql.includes(LOCK_BED_TYPE));
    const count = order.findIndex(sql =>
      sql.includes('AS bed_count FROM beds'),
    );
    const remove = order.findIndex(sql =>
      sql.includes('DELETE FROM bed_types'),
    );
    expect(order[0]).toBe('BEGIN');
    expect(lock).toBeGreaterThan(0);
    expect(count).toBeGreaterThan(lock);
    expect(remove).toBeGreaterThan(count);
    expect(order.at(-1)).toBe('COMMIT');
  });

  const type = {
    name: 'ICU',
    description: null,
    status: 'Active' as const,
    room_types: ['ICU' as const],
    tag_ids: [OXYGEN],
  };

  it('saves the room types a bed type is used in and the tags it allows', async () => {
    db.replies = [
      ['FROM bed_tags WHERE id = ANY', [{n: 1}]],
      ['INSERT INTO bed_types', [{id: BED_TYPE}]],
    ];
    await bedTypesService.create(scope, type).catch(() => undefined);
    expect(call('INSERT INTO bed_types')?.params).toContain(type.room_types);
    expect(call('INSERT INTO bed_type_tags')?.params).toEqual([
      BED_TYPE,
      [OXYGEN],
      TENANT,
    ]);
  });

  it('refuses tags of another hospital', async () => {
    db.replies = [['FROM bed_tags WHERE id = ANY', [{n: 0}]]];
    await expect(bedTypesService.create(scope, type)).rejects.toThrow(
      'valid bed tags',
    );
    expect(ran('INSERT INTO bed_types')).toBe(false);
  });

  it('locks the bed type before checking the beds that use it', async () => {
    db.replies = [
      [LOCK_BED_TYPE, [{}]],
      ['FROM bed_tags WHERE id = ANY', [{n: 1}]],
      ['UPDATE bed_types', [{}]],
      ['FROM bed_types c', [{id: BED_TYPE}]],
    ];
    await bedTypesService.update(scope, BED_TYPE, type);
    const order = db.calls.map(({sql}) => sql);
    const lock = order.findIndex(sql => sql.includes(LOCK_BED_TYPE));
    expect(lock).toBeGreaterThan(-1);
    expect(
      order.findIndex(sql => sql.includes('JOIN rooms r')),
    ).toBeGreaterThan(lock);
    expect(
      order.findIndex(sql => sql.includes('UPDATE bed_types')),
    ).toBeGreaterThan(lock);

    // A bed type that is gone is not found, and nothing is saved.
    db.calls = [];
    db.replies = [];
    await expect(bedTypesService.update(scope, BED_TYPE, type)).rejects.toThrow(
      'not found',
    );
    expect(ran('UPDATE bed_types')).toBe(false);
  });

  it('cannot drop a room type or tag its beds still use', async () => {
    db.replies = [
      [LOCK_BED_TYPE, [{}]],
      ['FROM bed_tags WHERE id = ANY', [{n: 1}]],
      ['JOIN rooms r', [{room_type: 'General', beds: 2}]],
    ];
    await expect(bedTypesService.update(scope, BED_TYPE, type)).rejects.toThrow(
      'room types you removed (2 in General rooms)',
    );
    db.replies = [
      [LOCK_BED_TYPE, [{}]],
      ['FROM bed_tags WHERE id = ANY', [{n: 1}]],
      ['FROM bed_tag_links l', [{name: 'Ventilator', beds: 1}]],
    ];
    await expect(bedTypesService.update(scope, BED_TYPE, type)).rejects.toThrow(
      'tags you removed (Ventilator on 1 bed)',
    );
    expect(ran('UPDATE bed_types')).toBe(false);
    expect(ran('INSERT INTO bed_type_tags')).toBe(false);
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
      [ACTIVE_BRANCH, [{}]],
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed()]],
      [PATIENT_CHECK, [{same_hospital: true}]],
      ['INSERT INTO bed_bookings', [{id: BOOKING}]],
      [GET_BOOKING, [{id: BOOKING}]],
    ] as [string, unknown[]][];

  it('lists the patients of a hospital to admit, before a branch is chosen', async () => {
    const HOSP = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    await bedBookingsService.listPatients(scope, {hospital_id: HOSP});
    expect(call('FROM patients p')?.params).toEqual([
      TENANT,
      null,
      null,
      HOSP,
      expect.any(Array),
    ]);
  });

  it('is refused in an inactive branch, also with a free bed chosen', async () => {
    db.replies = freeBed().filter(([sql]) => sql !== ACTIVE_BRANCH);
    await expect(
      bedBookingsService.createBooking(scope, admit),
    ).rejects.toThrow('active branch');
    expect(ran('INSERT INTO bed_bookings')).toBe(false);
  });

  it('lists inactive branches only when asked for those with admitted patients', async () => {
    await roomsService.listBranches(scope, HOSPITAL);
    await roomsService.listBranches(scope, undefined, true);
    const lists = db.calls.filter(({sql}) => sql.includes('AS hospital_name'));
    expect(lists.map(({params}) => params)).toEqual([
      [TENANT, null, HOSPITAL, false],
      [TENANT, null, null, true],
    ]);
  });

  it('refuses a patient registered with another hospital', async () => {
    db.replies = [
      [PATIENT_CHECK, [{same_hospital: false}]],
      ...freeBed().filter(([sql]) => sql !== PATIENT_CHECK),
    ];
    await expect(
      bedBookingsService.createBooking(scope, admit),
    ).rejects.toThrow('registered with another hospital');
    expect(ran('INSERT INTO bed_bookings')).toBe(false);
  });

  it('records the expected discharge as the end of the date range', async () => {
    db.replies = freeBed();
    await bedBookingsService.createBooking(scope, {
      ...admit,
      discharge_planned_date: '2026-12-14T18:29:59Z',
    });
    expect(call('INSERT INTO bed_bookings')?.params.at(-2)).toBe(
      '2026-12-14T18:29:59Z',
    );
  });

  it('gives a new admission the next admission number of the year', async () => {
    const year = new Date().getFullYear();
    db.replies = freeBed();
    await bedBookingsService.createBooking(scope, admit);
    expect(call('pg_advisory_xact_lock')?.params).toEqual([
      `bed_bookings.admission_number:${TENANT}`,
    ]);
    expect(call('MAX(SUBSTRING(admission_number')?.params).toEqual([
      TENANT,
      `ADM-${year}-%`,
    ]);
    expect(call('INSERT INTO bed_bookings')?.params[1]).toBe(
      `ADM-${year}-00001`,
    );

    // The number follows the last one given this year.
    db.calls = [];
    db.replies = [
      ['MAX(SUBSTRING(admission_number', [{last: 41}]],
      ...freeBed(),
    ];
    await bedBookingsService.createBooking(scope, admit);
    expect(call('INSERT INTO bed_bookings')?.params[1]).toBe(
      `ADM-${year}-00042`,
    );
  });

  it('finds an admission by its admission number', async () => {
    await bedBookingsService.listBookings(scope, {search: 'ADM-2026-00042'});
    expect(call('FROM bed_bookings k')?.sql).toContain(
      'k.admission_number, p.name',
    );
  });

  it('assigns an active nurse of the branch from Staff Management', async () => {
    const NURSE = '99999999-9999-4999-8999-999999999999';
    const withNurse = createBookingInput.parse({
      ...admit,
      assigned_nurse_id: NURSE,
    });
    db.replies = [...freeBed(), ['FROM hospital_staff s', [{'?column?': 1}]]];
    await bedBookingsService.createBooking(scope, withNurse);
    expect(call('FROM hospital_staff s')?.sql).toContain("LIKE '%nurse%'");
    expect(call('FROM hospital_staff s')?.params).toEqual([
      NURSE,
      BRANCH,
      TENANT,
    ]);
    // One of no branch must still be of the branch's hospital, and the branch of the tenant.
    expect(call('FROM hospital_staff s')?.sql).toContain(
      's.branch_id IS NULL AND s.hospital_id = b.hospital_id',
    );
    expect(call('FROM hospital_staff s')?.sql).toContain('b.tenant_id = $3');
    expect(call('FROM hospital_staff s')?.sql).not.toContain(
      'OR s.branch_id IS NULL)',
    );
    expect(call('INSERT INTO bed_bookings')?.params.at(-1)).toBe(NURSE);

    // Someone who is not an active nurse of this branch is refused.
    db.calls = [];
    db.replies = freeBed();
    await expect(
      bedBookingsService.createBooking(scope, withNurse),
    ).rejects.toThrow('active nurse of this branch');
    expect(ran('INSERT INTO bed_bookings')).toBe(false);

    // No nurse chosen: nothing to check, stored as none.
    db.calls = [];
    db.replies = freeBed();
    await bedBookingsService.createBooking(scope, admit);
    expect(ran('FROM hospital_staff s')).toBe(false);
    expect(call('INSERT INTO bed_bookings')?.params.at(-1)).toBeNull();
  });

  it('lists only active nurses of the branch for the nurse field', async () => {
    await bedBookingsService.listNurses(scope, BRANCH);
    const query = call('FROM hospital_staff s');
    expect(query?.sql).toContain("LIKE '%nurse%'");
    expect(query?.sql).toContain("= 'ACTIVE'");
    expect(query?.params).toEqual([null, BRANCH, TENANT]);
    // Nurses of no branch only when they are of this branch's hospital.
    expect(query?.sql).toContain(
      's.branch_id IS NULL AND s.hospital_id = b.hospital_id',
    );
    expect(query?.sql).toContain('b.tenant_id = $3');
  });

  it('admits into the bed through a bed assignment, with history', async () => {
    db.replies = freeBed();
    await expect(
      bedBookingsService.createBooking(scope, admit),
    ).resolves.toEqual({id: BOOKING});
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
    ['occupied', {occupied: true}, 'occupied'],
    ['inactive', {status: 'Inactive'}, 'bed is inactive'],
  ])('refuses a bed that is %s', async (_name, over, message) => {
    db.replies = [
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed(over)]],
    ];
    await expect(
      bedBookingsService.createBooking(scope, admit),
    ).rejects.toThrow(message);
    expect(ran('INSERT INTO bed_bookings')).toBe(false);
  });

  it('refuses an inactive room or ward, another branch and a patient out of reach', async () => {
    db.replies = [
      [LOCK_ROOM, [room({status: 'Inactive'})]],
      [LOCK_BED, [bed()]],
      [ACTIVE_BRANCH, [{}]],
    ];
    await expect(
      bedBookingsService.createBooking(scope, admit),
    ).rejects.toThrow('room is inactive');
    db.replies[0] = [LOCK_ROOM, [room({ward_status: 'Inactive'})]];
    await expect(
      bedBookingsService.createBooking(scope, admit),
    ).rejects.toThrow('ward of this room');
    db.replies[0] = [LOCK_ROOM, [room()]];
    await expect(
      bedBookingsService.createBooking(scope, {
        ...admit,
        branch_id: OTHER_BRANCH,
      }),
    ).rejects.toThrow('selected branch');
    await expect(
      bedBookingsService.createBooking(scope, admit),
    ).rejects.toThrow('active patient');
    expect(ran('INSERT INTO bed_bookings')).toBe(false);
  });

  it('refuses a patient who already has an open admission', async () => {
    db.replies = [
      ...freeBed(),
      ['SELECT booking_status FROM bed_bookings', [{booking_status: 'Active'}]],
    ];
    await expect(
      bedBookingsService.createBooking(scope, admit),
    ).rejects.toThrow('already admitted');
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
    expect(call('INSERT INTO bed_booking_events')?.params).toContain(
      'Requested',
    );
  });

  it('admits a waiting patient only once', async () => {
    db.replies = [
      [
        LOCK_BOOKING,
        [booking({booking_status: 'Requested', room_id: null, bed_id: null})],
      ],
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed()]],
      [GET_BOOKING, [{id: BOOKING}]],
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
    await expect(
      bedBookingsService.admitBooking(scope, BOOKING, place),
    ).rejects.toThrow('is admitted, so the booking cannot be admitted');
  });

  it('does not admit from the queue after the expected discharge', async () => {
    const waiting = booking({
      booking_status: 'Requested',
      room_id: null,
      bed_id: null,
      discharge_planned_date: new Date('2026-12-10T10:00:00Z'),
    });
    db.replies = [
      [LOCK_BOOKING, [waiting]],
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed()]],
      [GET_BOOKING, [{id: BOOKING}]],
    ];
    await expect(
      bedBookingsService.admitBooking(scope, BOOKING, {
        room_id: ROOM,
        bed_id: BED,
        admission_date: '2026-12-11T10:00:00Z',
      }),
    ).rejects.toThrow('cannot be after the expected discharge date');
    expect(ran(`SET booking_status = 'Active'`)).toBe(false);
    expect(ran('INSERT INTO bed_assignments')).toBe(false);

    // On or before the expected discharge, the patient is admitted.
    await bedBookingsService.admitBooking(scope, BOOKING, {
      room_id: ROOM,
      bed_id: BED,
      admission_date: '2026-12-10T10:00:00Z',
    });
    expect(ran(`SET booking_status = 'Active'`)).toBe(true);
  });
});

describe('admission history', () => {
  it('shows staff which patient a corrected admission moved from and to', async () => {
    db.replies = [[GET_BOOKING, [{id: BOOKING}]]];
    await bedBookingsService.getHistory(scope, BOOKING);
    const events = call('FROM bed_booking_events e');
    expect(events?.sql).toContain('e.from_patient_id');
    expect(events?.sql).toContain('e.to_patient_id');
    expect(events?.sql).toContain('AS from_patient_code');
    expect(events?.sql).toContain('AS to_patient_code');
  });

  it("never gives the patient portal another patient's details", async () => {
    db.replies = [[GET_BOOKING, [{id: BOOKING}]]];
    await bedBookingsService.listPatientAdmissions(TENANT, PATIENT);
    const events = call('FROM bed_booking_events e');
    expect(events?.sql).not.toContain('patient');
  });
});

describe('editing an admission', () => {
  const details = updateBookingSchema.parse({
    admission_date: '2026-12-11T10:00:00Z',
  });

  it('corrects the recorded bed, keeping the stay, and needs a reason', async () => {
    db.replies = [
      [LOCK_BOOKING, [booking()]],
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed({id: OTHER_BED})]],
      [GET_BOOKING, [{id: BOOKING}]],
    ];
    const fix = {...details, room_id: ROOM, bed_id: OTHER_BED};
    await expect(
      bedBookingsService.updateBooking(scope, BOOKING, fix),
    ).rejects.toThrow('reason for the bed change');
    expect(ran(LOCK_BED)).toBe(false);

    await bedBookingsService.updateBooking(scope, BOOKING, {
      ...fix,
      bed_change_reason: 'Wrong bed chosen',
    });
    // The open stay is moved, not ended: no transfer, no new assignment.
    expect(call('UPDATE bed_assignments SET room_id')?.params).toEqual([
      BOOKING,
      ROOM,
      OTHER_BED,
    ]);
    expect(ran('INSERT INTO bed_assignments')).toBe(false);
    expect(ran(`end_reason = $2`)).toBe(false);
    expect(call('INSERT INTO bed_booking_events')?.params).toEqual(
      expect.arrayContaining([
        'Edited',
        BED,
        OTHER_BED,
        'Bed corrected: Wrong bed chosen',
      ]),
    );
  });

  it('keeps the expected discharge unless a new one is given', async () => {
    const planned = new Date('2026-12-15T00:00:00Z');
    db.replies = [
      [LOCK_BOOKING, [booking({discharge_planned_date: planned})]],
      [GET_BOOKING, [{id: BOOKING}]],
    ];
    await bedBookingsService.updateBooking(scope, BOOKING, details);
    expect(call('discharge_planned_date = $10')?.params[9]).toEqual(planned);
    // The nurse is kept too when an edit does not send one.
    expect(call('assigned_nurse_id = CASE')?.params.slice(10)).toEqual([
      true,
      null,
    ]);

    db.calls = [];
    await bedBookingsService.updateBooking(scope, BOOKING, {
      ...details,
      discharge_planned_date: '2026-12-20T00:00:00Z',
    });
    expect(call('discharge_planned_date = $10')?.params[9]).toEqual(
      new Date('2026-12-20T00:00:00Z'),
    );

    // A patient waiting for discharge keeps a planned date.
    db.replies[0] = [
      LOCK_BOOKING,
      [booking({booking_status: 'DischargeRequested'})],
    ];
    await expect(
      bedBookingsService.updateBooking(scope, BOOKING, {
        ...details,
        discharge_planned_date: null,
      }),
    ).rejects.toThrow('planned discharge date');
  });

  it('refuses an occupied bed when correcting the bed', async () => {
    db.replies = [
      [LOCK_BOOKING, [booking()]],
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed({id: OTHER_BED, occupied: true})]],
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
      [
        LOCK_BOOKING,
        [booking({booking_status: 'Requested', room_id: null, bed_id: null})],
      ],
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed()]],
      [GET_BOOKING, [{id: BOOKING}]],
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
    expect(call('INSERT INTO bed_booking_events')?.params).toContain(
      'Admitted',
    );
  });

  it('corrects the patient only to one without an open admission', async () => {
    const OTHER_PATIENT = '67666666-6666-4666-8666-666666666666';
    db.replies = [
      [LOCK_BOOKING, [booking()]],
      [PATIENT_CHECK, [{same_hospital: true}]],
      [GET_BOOKING, [{id: BOOKING}]],
    ];
    await bedBookingsService.updateBooking(scope, BOOKING, {
      ...details,
      patient_id: OTHER_PATIENT,
    });
    expect(call('SET patient_id')?.params).toEqual([
      BOOKING,
      TENANT,
      OTHER_PATIENT,
    ]);
    expect(call('INSERT INTO bed_booking_events')?.params).toContain(
      'Patient corrected',
    );
    // The audit trail says whose admission it was, and whose it became.
    expect(call('INSERT INTO bed_booking_events')?.params.slice(-2)).toEqual([
      PATIENT,
      OTHER_PATIENT,
    ]);

    db.calls = [];
    db.replies.splice(1, 0, [
      'SELECT booking_status FROM bed_bookings',
      [{booking_status: 'Requested'}],
    ]);
    await expect(
      bedBookingsService.updateBooking(scope, BOOKING, {
        ...details,
        patient_id: OTHER_PATIENT,
      }),
    ).rejects.toThrow('already waiting');
    expect(ran('SET patient_id')).toBe(false);
  });
});

describe('transfer', () => {
  const move = {room_id: ROOM, bed_id: OTHER_BED, reason: 'Needs oxygen'};

  it('closes the old bed, opens the new one and keeps the same admission', async () => {
    db.replies = [
      [LOCK_BOOKING, [booking()]],
      [LOCK_ROOM, [room()]],
      [LOCK_BED, [bed({id: OTHER_BED})]],
      [GET_BOOKING, [{id: BOOKING}]],
    ];
    await bedBookingsService.transferBooking(scope, BOOKING, move);
    expect(call('UPDATE bed_assignments')?.params).toEqual([
      BOOKING,
      'Transfer',
      'Nurse Asha',
    ]);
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
      [LOCK_BED, [bed({id: OTHER_BED, occupied: true})]],
    ];
    await expect(
      bedBookingsService.transferBooking(scope, BOOKING, move),
    ).rejects.toThrow('occupied');

    db.replies = [[LOCK_BOOKING, [booking({booking_status: 'Discharged'})]]];
    await expect(
      bedBookingsService.transferBooking(scope, BOOKING, move),
    ).rejects.toThrow('is discharged');
    expect(ran('UPDATE bed_assignments')).toBe(false);
  });
});

describe('discharge', () => {
  const request = {planned_date: '2026-12-20T10:00:00Z', reason: 'Recovered'};

  it('keeps the bed when the discharge is only requested', async () => {
    db.replies = [
      [LOCK_BOOKING, [booking()]],
      [GET_BOOKING, [{id: BOOKING}]],
    ];
    await bedBookingsService.requestDischarge(scope, BOOKING, request);
    expect(ran(`booking_status = 'DischargeRequested'`)).toBe(true);
    expect(ran('UPDATE bed_assignments')).toBe(false);
  });

  it('needs a request first, then frees the bed when completed', async () => {
    db.replies = [[LOCK_BOOKING, [booking()]]];
    await expect(
      bedBookingsService.dischargeBooking(scope, BOOKING, {notes: null}),
    ).rejects.toThrow('Request the discharge first');
    expect(ran('UPDATE bed_assignments')).toBe(false);

    db.replies = [
      [LOCK_BOOKING, [booking({booking_status: 'DischargeRequested'})]],
      [GET_BOOKING, [{id: BOOKING}]],
    ];
    await bedBookingsService.dischargeBooking(scope, BOOKING, {
      notes: 'Stable',
    });
    expect(ran(`booking_status = 'Discharged'`)).toBe(true);
    expect(call('UPDATE bed_assignments')?.params).toEqual([
      BOOKING,
      'Discharge',
      'Nurse Asha',
    ]);
  });

  it('can be withdrawn, which keeps the patient admitted', async () => {
    db.replies = [
      [LOCK_BOOKING, [booking({booking_status: 'DischargeRequested'})]],
      [GET_BOOKING, [{id: BOOKING}]],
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
      bedBookingsService.dischargeBooking(scope, BOOKING, {notes: null}),
    ).rejects.toThrow('future');
  });
});

describe('cancellation', () => {
  it('cancels a waiting request with its reason', async () => {
    db.replies = [
      [
        LOCK_BOOKING,
        [booking({booking_status: 'Requested', room_id: null, bed_id: null})],
      ],
      [GET_BOOKING, [{id: BOOKING}]],
    ];
    await bedBookingsService.cancelBooking(
      scope,
      BOOKING,
      'Went to another hospital',
    );
    expect(call(`booking_status = 'Cancelled'`)?.params).toContain(
      'Went to another hospital',
    );
    expect(ran('UPDATE bed_assignments')).toBe(false);
  });

  it('does not cancel an admitted or closed booking through the ordinary cancel', async () => {
    db.replies = [[LOCK_BOOKING, [booking()]]];
    await expect(
      bedBookingsService.cancelBooking(scope, BOOKING, 'x'),
    ).rejects.toThrow('already admitted');
    db.replies = [[LOCK_BOOKING, [booking({booking_status: 'Discharged'})]]];
    await expect(
      bedBookingsService.cancelBooking(scope, BOOKING, 'x'),
    ).rejects.toThrow('is discharged');
    db.replies = [[LOCK_BOOKING, [booking({booking_status: 'Discharged'})]]];
    await expect(
      bedBookingsService.cancelAdmission(scope, BOOKING, 'x'),
    ).rejects.toThrow('is discharged');
    expect(ran(`booking_status = 'Cancelled'`)).toBe(false);
  });

  it('undoes an admission entered by mistake and frees the bed', async () => {
    db.replies = [
      [LOCK_BOOKING, [booking()]],
      [GET_BOOKING, [{id: BOOKING}]],
    ];
    await bedBookingsService.cancelAdmission(scope, BOOKING, 'Wrong patient');
    expect(ran(`booking_status = 'Cancelled'`)).toBe(true);
    expect(call('UPDATE bed_assignments')?.params).toEqual([
      BOOKING,
      'Cancel',
      'Nurse Asha',
    ]);
  });
});

describe('database guards', () => {
  it.each([
    [
      'uq_bed_bookings_active_bed',
      'This bed has just been booked for another patient.',
    ],
    [
      'uq_bed_assignments_open_bed',
      'This bed has just been booked for another patient.',
    ],
    [
      'uq_bed_bookings_open_patient',
      'This patient already has an open admission. Transfer or discharge them instead.',
    ],
  ])('reports a lost race on %s clearly', (constraint, message) => {
    const error = wardDatabaseError(
      Object.assign(new Error(), {code: '23505', constraint}),
    );
    expect(error).toMatchObject({statusCode: 409, message});
  });
});
