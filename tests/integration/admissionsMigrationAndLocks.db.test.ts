/**
 * Runs against a real, disposable PostgreSQL: a migration over existing data, and two
 * transactions racing, cannot be proven with mocks. Skipped unless PG_DISPOSABLE_URL is
 * set. Every test DROPS AND RECREATES the public schema, so never point it at a database
 * you care about. For example:
 *
 *   docker run -d --rm --name pg-disposable -e POSTGRES_PASSWORD=disposable \
 *     -p 127.0.0.1:55432:5432 --tmpfs /var/lib/postgresql postgres:18-alpine
 *   PG_DISPOSABLE_URL=postgresql://postgres:disposable@127.0.0.1:55432/postgres \
 *     npx vitest run tests/integration/admissionsMigrationAndLocks.db.test.ts
 *
 * The races are made certain rather than left to timing: the test itself holds the lock
 * the other side takes, starts the real service call, checks that it waits for that lock,
 * then finishes its side and checks what the service decided.
 */
import type {MigrationBuilder} from 'node-pg-migrate';
import {Pool, type PoolClient} from 'pg';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

vi.mock('@/db/pool.js', async () => {
  const pg = await import('pg');
  return {
    pool: new pg.Pool({
      connectionString: process.env['PG_DISPOSABLE_URL'],
      max: 10,
    }),
  };
});

import {pool as servicePool} from '@/db/pool.js';
import {createBookingInput} from '@/modules/bed_bookings/bed_bookings.schema.js';
import {bedBookingsService} from '@/modules/bed_bookings/bed_bookings.service.js';
import {bedTypeSchema, bedTypesService} from '@/modules/beds/bedCatalog.js';
import {bedSchema} from '@/modules/beds/beds.schema.js';
import {bedsService} from '@/modules/beds/beds.service.js';
import {roomSchema} from '@/modules/rooms/rooms.schema.js';
import {roomsService} from '@/modules/rooms/rooms.service.js';

import * as roomsAndBeds from '../../migrations/1803900000000_create_rooms_beds_and_bed_bookings.js';
import * as admissions from '../../migrations/1804600000000_ward_hierarchy_and_admissions.js';
import * as bedTypeLinks from '../../migrations/1804700000000_bed_type_room_types_and_tags.js';
import * as nurse from '../../migrations/1804800000000_admission_assigned_nurse.js';
import * as admissionNumber from '../../migrations/1804900000000_admission_number.js';
import * as eventPatients from '../../migrations/1805300000000_bed_booking_event_patients.js';

const URL = process.env['PG_DISPOSABLE_URL'];

interface Migration {
  up: (pgm: MigrationBuilder) => Promise<void>;
  down: (pgm: MigrationBuilder) => Promise<void>;
}

const TENANT = '11111111-1111-4111-8111-111111111111';
const HOSPITAL = '88888888-8888-4888-8888-888888888888';
const BRANCH = '22222222-2222-4222-8222-222222222222';
const ROOM = '44444444-4444-4444-8444-444444444444';
const BED = '55555555-5555-4555-8555-555555555555';
const PATIENT = '66666666-6666-4666-8666-666666666666';
const scope = {
  tenantId: TENANT,
  branchId: null,
  userId: 'abababab-abab-4bab-8bab-abababababab',
  userName: 'Test',
};

/** The tables the migrations and the services read, with only the columns they use. */
const BASE_TABLES = `
  CREATE TABLE tenants (id uuid PRIMARY KEY);
  CREATE TABLE hospitals (id uuid PRIMARY KEY, tenant_id uuid, name text, hospital_code text, status text DEFAULT 'ACTIVE');
  CREATE TABLE hospital_branches (id uuid PRIMARY KEY, tenant_id uuid, hospital_id uuid, name text, branch_code text, status text DEFAULT 'ACTIVE');
  CREATE TABLE patients (id uuid PRIMARY KEY, tenant_id uuid, hospital_id uuid, branch_id uuid, name text, phone text,
    gender text, date_of_birth date, email text, blood_group text, patient_code text, patient_id text, status text DEFAULT 'ACTIVE');
  CREATE TABLE specialties (id uuid PRIMARY KEY, name text);
  CREATE TABLE doctors (id uuid PRIMARY KEY, tenant_id uuid, branch_id uuid, name text, specialization text,
    specialty_id uuid, is_active boolean, status text);
  CREATE TABLE hospital_staff (id uuid PRIMARY KEY, hospital_id uuid, branch_id uuid, name text, role text, phone text,
    staff_code text, status text DEFAULT 'ACTIVE');
  CREATE TABLE rbac_modules (slug text PRIMARY KEY, name text, description text);
  CREATE TABLE rbac_role_permissions (role_name text, module_slug text, can_read boolean, can_write boolean,
    can_delete boolean, can_create boolean, can_update boolean, can_manage boolean, PRIMARY KEY (role_name, module_slug));
  INSERT INTO tenants VALUES ('${TENANT}');
  INSERT INTO hospitals (id, tenant_id, name) VALUES ('${HOSPITAL}', '${TENANT}', 'City Hospital');
  INSERT INTO hospital_branches (id, tenant_id, hospital_id, name) VALUES ('${BRANCH}', '${TENANT}', '${HOSPITAL}', 'Main');
  INSERT INTO patients (id, tenant_id, hospital_id, branch_id, name) VALUES ('${PATIENT}', '${TENANT}', '${HOSPITAL}', '${BRANCH}', 'Asha');
`;

describe.skipIf(!URL)('admissions on a disposable PostgreSQL', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = new Pool({connectionString: URL, max: 10});
  });
  afterAll(async () => {
    await pool?.end();
    await servicePool.end();
  });
  beforeEach(async () => {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await pool.query(BASE_TABLES);
  });

  /** Runs a migration as node-pg-migrate does: all its SQL in one transaction. */
  async function migrate(m: Migration, direction: 'up' | 'down' = 'up') {
    const sqls: string[] = [];
    await m[direction]({
      sql: (s: string) => sqls.push(s),
    } as unknown as MigrationBuilder);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const sql of sqls) await client.query(sql);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  const NEW_MIGRATIONS = [
    admissions,
    bedTypeLinks,
    nurse,
    admissionNumber,
    eventPatients,
  ];

  async function upgrade() {
    for (const m of NEW_MIGRATIONS) await migrate(m);
  }

  /** The schema before this release, with a room of `beds` beds. */
  async function legacy(beds: number) {
    await migrate(roomsAndBeds);
    await pool.query(
      `INSERT INTO rooms (id, tenant_id, branch_id, room_number, room_type)
       VALUES ($1, $2, $3, '101', 'General')`,
      [ROOM, TENANT, BRANCH],
    );
    await pool.query(
      `INSERT INTO beds (tenant_id, branch_id, room_id, bed_number, created_at)
       SELECT $1, $2, $3, 'B' || n, NOW() + n * INTERVAL '1 second' FROM generate_series(1, $4::int) n`,
      [TENANT, BRANCH, ROOM, beds],
    );
  }

  const exists = async (table: string) =>
    (
      await pool.query<{t: string | null}>(
        'SELECT to_regclass($1)::text AS t',
        [table],
      )
    ).rows[0]!.t !== null;

  describe('migration over existing data', () => {
    it('stops, changing nothing, when a patient has two open bookings', async () => {
      await legacy(2);
      await pool.query(
        `INSERT INTO bed_bookings (tenant_id, branch_id, patient_id, room_id, bed_id, admission_date)
         SELECT $1, $2, $3, $4, d.id, NOW() FROM beds d`,
        [TENANT, BRANCH, PATIENT, ROOM],
      );
      await expect(migrate(admissions)).rejects.toThrow(
        'more than one open bed booking',
      );
      expect(await exists('wards')).toBe(false);
      const {rows} = await pool.query(
        "SELECT COUNT(*)::int AS n FROM bed_bookings WHERE booking_status = 'Active'",
      );
      expect(rows[0].n).toBe(2);
    });

    it('stops on a room of more than 500 beds', async () => {
      await legacy(501);
      await expect(migrate(admissions)).rejects.toThrow('more than 500 beds');
      expect(await exists('wards')).toBe(false);
    });

    it('lays a room of over 50 beds out in rows of at most 50, every bed in its own place', async () => {
      await legacy(120);
      await upgrade();
      const {rows: rooms} = await pool.query(
        'SELECT capacity, layout_rows, layout_columns FROM rooms WHERE id = $1',
        [ROOM],
      );
      expect(rooms[0]).toEqual({
        capacity: 120,
        layout_rows: 3,
        layout_columns: 40,
      });
      const {rows: beds} = await pool.query(
        `SELECT COUNT(*)::int AS n, COUNT(DISTINCT (row_position, column_position))::int AS places,
                MAX(row_position)::int AS max_row, MAX(column_position)::int AS max_column
           FROM beds WHERE room_id = $1`,
        [ROOM],
      );
      expect(beds[0]).toEqual({
        n: 120,
        places: 120,
        max_row: 3,
        max_column: 40,
      });
      // The room can be saved as it is: rows x columns = capacity.
      expect(
        roomSchema.safeParse({
          hospital_id: HOSPITAL,
          branch_id: BRANCH,
          ward_id: '33333333-3333-4333-8333-333333333333',
          room_number: '101',
          room_type: 'General',
          floor: 'G',
          capacity: 120,
          layout_rows: 3,
          layout_columns: 40,
        }).success,
      ).toBe(true);
    });

    it('keeps a room of up to 50 beds on one row, as before', async () => {
      await legacy(7);
      await upgrade();
      const {rows} = await pool.query(
        'SELECT capacity, layout_rows, layout_columns FROM rooms WHERE id = $1',
        [ROOM],
      );
      expect(rows[0]).toEqual({capacity: 7, layout_rows: 1, layout_columns: 7});
    });

    it('numbers admissions past 99999 without two sharing a number', async () => {
      await pool.query(
        `CREATE TABLE bed_bookings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid,
                                    created_at timestamptz)`,
      );
      await pool.query(
        `INSERT INTO bed_bookings (tenant_id, created_at)
         SELECT $1, TIMESTAMPTZ '2026-01-01 00:00:00+00' + n * INTERVAL '1 second'
           FROM generate_series(1, 100001) n`,
        [TENANT],
      );
      await migrate(admissionNumber);
      const {rows} = await pool.query(
        `SELECT COUNT(DISTINCT admission_number)::int AS numbers,
                MAX(admission_number) FILTER (WHERE created_at = TIMESTAMPTZ '2026-01-01 00:00:00+00' + 100000 * INTERVAL '1 second') AS hundred_thousandth,
                MIN(admission_number) AS first
           FROM bed_bookings`,
      );
      expect(rows[0]).toEqual({
        numbers: 100001,
        hundred_thousandth: 'ADM-2026-100000',
        first: 'ADM-2026-00001',
      });
    });
  });

  describe('rollback', () => {
    it('refuses while a request has no bed, and deletes nothing', async () => {
      await legacy(1);
      await upgrade();
      await pool.query(
        `INSERT INTO bed_bookings (tenant_id, branch_id, patient_id, admission_date, booking_status)
         VALUES ($1, $2, $3, NOW(), 'Requested')`,
        [TENANT, BRANCH, PATIENT],
      );
      for (const m of [eventPatients, admissionNumber, nurse, bedTypeLinks]) {
        await migrate(m, 'down');
      }
      await expect(migrate(admissions, 'down')).rejects.toThrow(
        'Rollback refused',
      );
      const {rows} = await pool.query(
        'SELECT COUNT(*)::int AS n FROM bed_bookings',
      );
      expect(rows[0].n).toBe(1);
      expect(await exists('wards')).toBe(true);
    });

    it('goes ahead when every admission has a bed', async () => {
      await legacy(1);
      await upgrade();
      for (const m of [...NEW_MIGRATIONS].reverse()) await migrate(m, 'down');
      expect(await exists('wards')).toBe(false);
    });

    it('keeps a patient correction in the event when its columns go', async () => {
      await legacy(1);
      await upgrade();
      const OTHER = '67666666-6666-4666-8666-666666666666';
      await pool.query(
        `INSERT INTO patients (id, tenant_id, name) VALUES ($1, $2, 'Ravi');
         `.trim(),
        [OTHER, TENANT],
      );
      const {rows} = await pool.query<{id: string}>(
        `INSERT INTO bed_bookings (tenant_id, branch_id, patient_id, admission_date, booking_status)
         VALUES ($1, $2, $3, NOW(), 'Requested') RETURNING id`,
        [TENANT, BRANCH, OTHER],
      );
      await pool.query(
        `INSERT INTO bed_booking_events (tenant_id, branch_id, booking_id, event_type, reason,
                                         from_patient_id, to_patient_id)
         VALUES ($1, $2, $3, 'Edited', 'Patient corrected', $4, $5)`,
        [TENANT, BRANCH, rows[0]!.id, PATIENT, OTHER],
      );
      await migrate(eventPatients, 'down');
      const {rows: events} = await pool.query(
        'SELECT reason FROM bed_booking_events',
      );
      expect(events[0].reason).toBe(
        `Patient corrected. Patient changed from ${PATIENT} to ${OTHER}`,
      );
    });
  });

  describe('races', () => {
    const WARD = '77777777-7777-4777-8777-777777777777';
    const BED_TYPE = '99999999-9999-4999-8999-999999999999';

    /** A ward, an ICU room in it with one bed, and a bed type for ICU and General rooms. */
    async function ward() {
      await migrate(roomsAndBeds);
      await upgrade();
      await pool.query(
        `INSERT INTO wards (id, tenant_id, branch_id, ward_name, ward_code) VALUES ($1, $2, $3, 'ICU Ward', 'ICU');
         `.trim(),
        [WARD, TENANT, BRANCH],
      );
      await pool.query(
        `INSERT INTO rooms (id, tenant_id, branch_id, ward_id, room_number, room_type, floor, capacity, layout_rows, layout_columns)
         VALUES ($1, $2, $3, $4, '101', 'ICU', 'G', 2, 1, 2)`,
        [ROOM, TENANT, BRANCH, WARD],
      );
      await pool.query(
        `INSERT INTO bed_types (id, tenant_id, name, room_types) VALUES ($1, $2, 'Critical', ARRAY['ICU', 'General'])`,
        [BED_TYPE, TENANT],
      );
      await pool.query(
        `INSERT INTO beds (id, tenant_id, branch_id, room_id, bed_number, bed_type_id, row_position, column_position)
         VALUES ($1, $2, $3, $4, 'B1', $5, 1, 1)`,
        [BED, TENANT, BRANCH, ROOM, BED_TYPE],
      );
    }

    /** Whether some other session is waiting for a row lock, within a few seconds. */
    async function someoneWaits(): Promise<boolean> {
      for (let i = 0; i < 60; i += 1) {
        const {rows} = await pool.query(
          `SELECT COUNT(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        if (rows[0].n > 0) return true;
        await new Promise(r => setTimeout(r, 50));
      }
      return false;
    }

    /** Holds a transaction open in the test, as the other side of the race. */
    async function holding<T>(
      run: (client: PoolClient) => Promise<void>,
      race: () => Promise<T>,
      finish: (client: PoolClient) => Promise<void>,
    ): Promise<{waited: boolean; outcome: T | Error}> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await run(client);
        const outcome = race().then(
          v => v,
          (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
        );
        const waited = await someoneWaits();
        await finish(client);
        await client.query('COMMIT');
        return {waited, outcome: await outcome};
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    it('an admission waits for a ward being made inactive, then refuses the bed', async () => {
      await ward();
      const {waited, outcome} = await holding(
        // The ward change has locked the ward and found no occupied bed.
        c =>
          c
            .query('SELECT 1 FROM wards WHERE id = $1 FOR UPDATE', [WARD])
            .then(() => undefined),
        () =>
          bedBookingsService.createBooking(
            scope,
            createBookingInput.parse({
              patient_id: PATIENT,
              branch_id: BRANCH,
              room_id: ROOM,
              bed_id: BED,
              admission_date: '2026-12-01T10:00:00Z',
              admission_type: 'Emergency',
            }),
          ),
        c =>
          c
            .query("UPDATE wards SET status = 'Inactive' WHERE id = $1", [WARD])
            .then(() => undefined),
      );
      expect(waited).toBe(true);
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toContain(
        'ward of this room is inactive',
      );
      const {rows} = await pool.query(
        `SELECT COUNT(*)::int AS n FROM bed_assignments a JOIN rooms r ON r.id = a.room_id
           JOIN wards w ON w.id = r.ward_id WHERE a.ended_at IS NULL AND w.status = 'Inactive'`,
      );
      expect(rows[0].n).toBe(0);
    });

    it('a new bed waits for its bed type being changed, then is checked against the change', async () => {
      await ward();
      const {waited, outcome} = await holding(
        c =>
          c
            .query('SELECT 1 FROM bed_types WHERE id = $1 FOR UPDATE', [
              BED_TYPE,
            ])
            .then(() => undefined),
        () =>
          bedsService.createBed(
            scope,
            bedSchema.parse({
              room_id: ROOM,
              bed_number: 'B2',
              bed_type_id: BED_TYPE,
              row_position: 1,
              column_position: 2,
            }),
          ),
        c =>
          c
            .query(
              "UPDATE bed_types SET room_types = ARRAY['General'] WHERE id = $1",
              [BED_TYPE],
            )
            .then(() => undefined),
      );
      expect(waited).toBe(true);
      expect((outcome as Error).message).toContain('not used in ICU rooms');
    });

    it('a bed type change waits for a bed being saved, then sees it', async () => {
      await ward();
      const {waited, outcome} = await holding(
        // A bed save has locked the type and added a second bed of it in the ICU room.
        async c => {
          await c.query('SELECT 1 FROM bed_types WHERE id = $1 FOR SHARE', [
            BED_TYPE,
          ]);
          await c.query('DELETE FROM beds WHERE id = $1', [BED]);
        },
        () =>
          bedTypesService.update(
            scope,
            BED_TYPE,
            bedTypeSchema.parse({name: 'Critical', room_types: ['General']}),
          ),
        c =>
          c
            .query(
              `INSERT INTO beds (tenant_id, branch_id, room_id, bed_number, bed_type_id, row_position, column_position)
               VALUES ($1, $2, $3, 'B9', $4, 1, 2)`,
              [TENANT, BRANCH, ROOM, BED_TYPE],
            )
            .then(() => undefined),
      );
      expect(waited).toBe(true);
      expect((outcome as Error).message).toContain(
        'room types you removed (1 in ICU rooms)',
      );
    });

    it('a room type change waits for its beds’ type being changed, then is checked against it', async () => {
      await ward();
      const {waited, outcome} = await holding(
        c =>
          c
            .query('SELECT 1 FROM bed_types WHERE id = $1 FOR UPDATE', [
              BED_TYPE,
            ])
            .then(() => undefined),
        () =>
          roomsService.updateRoom(
            scope,
            ROOM,
            roomSchema.parse({
              hospital_id: HOSPITAL,
              branch_id: BRANCH,
              ward_id: WARD,
              room_number: '101',
              room_type: 'General',
              floor: 'G',
              capacity: 2,
              layout_rows: 1,
              layout_columns: 2,
            }),
          ),
        c =>
          c
            .query(
              "UPDATE bed_types SET room_types = ARRAY['ICU'] WHERE id = $1",
              [BED_TYPE],
            )
            .then(() => undefined),
      );
      expect(waited).toBe(true);
      expect((outcome as Error).message).toContain('not used in General rooms');
    });
  });
});
