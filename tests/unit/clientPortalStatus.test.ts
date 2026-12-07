import {beforeEach, describe, expect, it, vi} from 'vitest';

const {clientQuery} = vi.hoisted(() => ({clientQuery: vi.fn()}));

vi.mock('@/db/pool.js', () => ({
  pool: {connect: vi.fn(async () => ({query: clientQuery, release: vi.fn()}))},
}));
vi.mock('argon2', () => ({hash: vi.fn(async () => 'hashed'), verify: vi.fn()}));
vi.mock('nodemailer', () => ({
  default: {createTransport: () => ({sendMail: vi.fn(async () => ({}))})},
}));

import {clientPortalsService} from '@/modules/client_portals/client_portals.service.js';

const LAB_ID = '55555555-5555-4555-8555-555555555555';

beforeEach(() => {
  clientQuery.mockReset();
  clientQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM labs')) return {rows: [{id: LAB_ID, name: 'Lab One'}]};
    if (sql.includes('INSERT INTO lab_portal_users')) {
      return {
        rows: [
          {id: 'acc-1', lab_id: LAB_ID, username: params[1], email: params[2], status: params[4]},
        ],
      };
    }
    return {rows: []};
  });
});

describe('client portal creation keeps the requested status', () => {
  it.each(['INACTIVE', 'ACTIVE'] as const)('creates the lab account as %s', async (status) => {
    const created = await clientPortalsService.create({
      lab_id: LAB_ID,
      username: 'labone',
      email: 'lab@example.com',
      password: 'secret123',
      status,
    } as never);

    const insert = clientQuery.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO lab_portal_users'),
    );
    expect(insert?.[1]).toContain(status);
    expect(created.status).toBe(status);
  });
});
