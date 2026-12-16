import request from 'supertest';
import {beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('@/modules/users/users.repository.js');
vi.mock('@/db/query.js', () => ({query: vi.fn(), queryOne: vi.fn()}));

import {query, queryOne} from '@/db/query.js';
import {buildApp} from '@/http/app.js';
import * as usersRepository from '@/modules/users/users.repository.js';
import type {AuthRole} from '@/modules/users/users.types.js';

import {
  ADMIN_ID,
  bearer,
  makeAuthContext,
  tokenFor,
} from '../helpers/fixtures.js';

const app = buildApp();
const URL = '/api/table-preferences/PATIENTS';
const PREFS = {
  columns: {email: false, city: true},
  order: ['name', 'city'],
  pinned: ['name'],
  density: 'compact',
};

function authAs(role: AuthRole): [string, string] {
  vi.mocked(usersRepository.findAuthContextById).mockResolvedValue(
    makeAuthContext({id: ADMIN_ID, role}),
  );
  return bearer(tokenFor({id: ADMIN_ID}));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(query).mockResolvedValue([]);
  vi.mocked(queryOne).mockResolvedValue(null);
});

describe('/api/table-preferences/:tableKey', () => {
  it('needs a login', async () => {
    expect((await request(app).get(URL)).status).toBe(401);
    expect((await request(app).put(URL).send(PREFS)).status).toBe(401);
    expect((await request(app).delete(URL)).status).toBe(401);
    expect(query).not.toHaveBeenCalled();
  });

  it.each(['patient', 'client_portal'] as const)(
    'is closed to %s accounts',
    async role => {
      const res = await request(app)
        .put(URL)
        .set(...authAs(role))
        .send(PREFS);
      expect(res.status).toBe(403);
      expect(query).not.toHaveBeenCalled();
    },
  );

  it.each(['admin', 'doctor', 'staff'] as const)(
    'returns the saved settings of a %s',
    async role => {
      vi.mocked(queryOne).mockResolvedValue({prefs: PREFS});
      const res = await request(app)
        .get(URL)
        .set(...authAs(role));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({prefs: PREFS});
      expect(vi.mocked(queryOne).mock.calls[0]?.[1]).toEqual([
        ADMIN_ID,
        'PATIENTS',
      ]);
    },
  );

  it('returns null when nothing was saved', async () => {
    const res = await request(app)
      .get(URL)
      .set(...authAs('admin'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({prefs: null});
  });

  it('saves for the logged-in user in one upsert', async () => {
    const res = await request(app)
      .put(URL)
      .set(...authAs('admin'))
      .send(PREFS);
    expect(res.status).toBe(200);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = vi.mocked(query).mock.calls[0]!;
    expect(sql).toMatch(/ON CONFLICT \(user_id, table_key\) DO UPDATE/);
    expect(params).toEqual([ADMIN_ID, 'PATIENTS', JSON.stringify(PREFS)]);
  });

  it.each([
    ['an unknown field, such as another user id', {...PREFS, userId: 'x'}],
    ['an unknown row height', {...PREFS, density: 'huge'}],
    ['a column that is not on or off', {...PREFS, columns: {email: 'no'}}],
    ['too many columns', {...PREFS, order: Array(101).fill('a')}],
    ['a missing part', {columns: {}}],
  ])('refuses %s', async (_name, body) => {
    const res = await request(app)
      .put(URL)
      .set(...authAs('admin'))
      .send(body);
    expect(res.status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses a malformed table name', async () => {
    const res = await request(app)
      .get('/api/table-preferences/bad%20name')
      .set(...authAs('admin'));
    expect(res.status).toBe(400);
  });

  it('reset deletes only this user and table', async () => {
    const res = await request(app)
      .delete(URL)
      .set(...authAs('admin'));
    expect(res.status).toBe(204);
    const [sql, params] = vi.mocked(query).mock.calls[0]!;
    expect(sql).toMatch(/WHERE user_id = \$1::uuid AND table_key = \$2/);
    expect(params).toEqual([ADMIN_ID, 'PATIENTS']);
  });
});
