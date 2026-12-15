import express from 'express';
import request from 'supertest';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const {state, query} = vi.hoisted(() => {
  const state = {rows: [] as Record<string, string>[], sql: [] as string[], insertError: null as Error | null};
  const query = vi.fn((sql: string, params: string[] = []) => Promise.resolve().then(() => {
    state.sql.push(sql);
    if (sql.startsWith('SELECT doctor_id') || sql.includes('FROM doctor_availability WHERE id = $1')) {
      const rows = state.rows.filter((r) => r['id'] === params[0]);
      return {rows, rowCount: rows.length};
    }
    if (sql.includes('WHERE doctor_id = $1 AND day_of_week = $2')) {
      return {
        rows: state.rows.filter(
          (r) => r['doctor_id'] === params[0] && r['day_of_week'] === params[1] && r['id'] !== params[2],
        ),
      };
    }
    if (sql.includes('INSERT INTO doctor_availability')) {
      if (state.insertError) throw state.insertError;
      return {rows: [{id: 'new'}]};
    }
    if (sql.includes('UPDATE doctor_availability')) return {rows: [{id: params[6]}]};
    return {rows: [], rowCount: 0};
  }));
  return {state, query};
});

vi.mock('@/db/pool.js', () => ({
  pool: {query, connect: vi.fn(() => Promise.resolve({query, release: vi.fn()}))},
}));
vi.mock('@/modules/appointments/appointments.repository.js', () => ({getDoctorAvailability: vi.fn()}));

import {DoctorAvailabilityController} from '@/modules/doctor_availability/doctor_availability.controller.js';

const DOCTOR = '11111111-1111-4111-8111-111111111111';
const OTHER_DOCTOR = '22222222-2222-4222-8222-222222222222';
const BRANCH = '33333333-3333-4333-8333-333333333333';
const OTHER_BRANCH = '44444444-4444-4444-8444-444444444444';

const app = express();
app.use(express.json());
app.post('/', DoctorAvailabilityController.create);
app.put('/:id', DoctorAvailabilityController.update);

const body = (extra = {}) => ({
  doctor_id: DOCTOR,
  branch_id: BRANCH,
  day_of_week: 'MONDAY',
  start_time: '09:00',
  end_time: '17:00',
  status: 'ACTIVE',
  ...extra,
});
const row = (id: string, extra = {}) => ({
  id,
  ...body(),
  start_time: '09:00:00',
  end_time: '17:00:00',
  ...extra,
});
const wrote = (kind: 'INSERT INTO' | 'UPDATE') =>
  state.sql.some((s) => s.includes(`${kind} doctor_availability`));

describe('doctor availability conflicts', () => {
  beforeEach(() => {
    state.rows = [];
    state.sql = [];
    state.insertError = null;
  });

  it.each([
    ['ACTIVE', 'ACTIVE'],
    ['INACTIVE', 'INACTIVE'],
    ['ACTIVE', 'INACTIVE'],
    ['INACTIVE', 'ACTIVE'],
  ])('refuses an identical entry (stored %s, new %s)', async (stored, status) => {
    state.rows = [row('a', {status: stored})];
    const res = await request(app).post('/').send(body({status}));
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('Monday (09:00 - 17:00) already exists at this branch');
    expect(wrote('INSERT INTO')).toBe(false);
    expect(state.sql).toContain('ROLLBACK');
  });

  it('takes the doctor lock before it checks and writes', async () => {
    const res = await request(app).post('/').send(body());
    expect(res.status).toBe(201);
    const at = (text: string) => state.sql.findIndex((s) => s.includes(text));
    expect(at('BEGIN')).toBeLessThan(at('pg_advisory_xact_lock'));
    expect(at('pg_advisory_xact_lock')).toBeLessThan(at('day_of_week = $2'));
    expect(at('day_of_week = $2')).toBeLessThan(at('INSERT INTO'));
    expect(at('INSERT INTO')).toBeLessThan(at('COMMIT'));
  });

  it('refuses active hours that overlap at another branch, but allows back-to-back hours', async () => {
    state.rows = [row('a', {branch_id: OTHER_BRANCH})];
    expect((await request(app).post('/').send(body({start_time: '16:00', end_time: '18:00'}))).status).toBe(409);
    expect((await request(app).post('/').send(body({start_time: '17:00', end_time: '18:00'}))).status).toBe(201);
  });

  it('refuses an end time that is not after the start time', async () => {
    const res = await request(app).post('/').send(body({end_time: '09:00'}));
    expect(res.status).toBe(400);
    expect(wrote('INSERT INTO')).toBe(false);
  });

  it('reports a unique-index violation as a conflict', async () => {
    state.insertError = Object.assign(new Error('duplicate key'), {code: '23505'});
    expect((await request(app).post('/').send(body())).status).toBe(409);
  });

  it('does not send database error text to the client', async () => {
    state.insertError = new Error('relation "secret" overlaps');
    const res = await request(app).post('/').send(body());
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Failed to create availability');
  });

  it('refuses an edit that turns an entry into a copy of another one', async () => {
    state.rows = [row('a'), row('b', {day_of_week: 'TUESDAY'})];
    const res = await request(app).put('/b').send(body());
    expect(res.status).toBe(409);
    expect(wrote('UPDATE')).toBe(false);
  });

  it("checks an edit against the entry's own doctor, not the one in the request", async () => {
    state.rows = [row('a'), row('b', {day_of_week: 'TUESDAY'})];
    const res = await request(app).put('/b').send(body({doctor_id: OTHER_DOCTOR}));
    expect(res.status).toBe(409);
  });

  it('still allows a slot-length change on schedules that already overlap', async () => {
    state.rows = [row('a'), row('b', {start_time: '10:00:00'})];
    const res = await request(app).put('/b').send(body({start_time: '10:00', slot_length: 15}));
    expect(res.status).toBe(200);
  });

  it('returns 404 for an entry that does not exist', async () => {
    expect((await request(app).put('/missing').send(body())).status).toBe(404);
  });
});
