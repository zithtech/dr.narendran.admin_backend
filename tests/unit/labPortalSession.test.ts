import * as argon2 from 'argon2';
import jwt from 'jsonwebtoken';
import {beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

const db = vi.hoisted((): {user: Record<string, unknown>} => ({user: {}}));

/** One lab account; a password change is written back to it. */
vi.mock('@/db/pool.js', () => {
  const query = vi.fn((sql: string, params: unknown[] = []) => {
    if (sql.includes('SET password_hash')) {
      db.user = {...db.user, password_hash: params[0]};
      return Promise.resolve({rows: []});
    }
    return Promise.resolve({
      rows: sql.includes('FROM lab_portal_users') ? [db.user] : [],
    });
  });
  return {
    pool: {query, connect: () => Promise.resolve({query, release: vi.fn()})},
  };
});

import {env} from '@/config/env.js';
import {requireLabPortalAuth} from '@/modules/lab_portal/lab_portal.middleware.js';
import {labPortalService} from '@/modules/lab_portal/lab_portal.service.js';

let hash = '';
beforeAll(async () => {
  hash = await argon2.hash('old-pass-1');
});
beforeEach(() => {
  db.user = {
    id: 'user-1',
    lab_id: 'lab-1',
    username: 'lab',
    email: 'lab@example.test',
    status: 'ACTIVE',
    lab_status: 'ACTIVE',
    must_change_password: false,
    password_hash: hash,
  };
});

/** What the middleware answers for a token: the error, or undefined when it lets it in. */
async function open(token: string) {
  const next = vi.fn();
  await requireLabPortalAuth(
    {headers: {authorization: `Bearer ${token}`}} as never,
    {} as never,
    next,
  );
  expect(next).toHaveBeenCalledTimes(1);
  return next.mock.calls[0]?.[0] as {statusCode?: number} | undefined;
}

describe('A lab portal session lasts only as long as its password', () => {
  it('opens with the token of a sign-in', async () => {
    const {token} = await labPortalService.login('lab', 'old-pass-1');
    expect(await open(token)).toBeUndefined();
  });

  it('ends when the password is reset elsewhere', async () => {
    const {token} = await labPortalService.login('lab', 'old-pass-1');
    db.user = {...db.user, password_hash: await argon2.hash('reset-pass-1')};
    expect((await open(token))?.statusCode).toBe(401);
  });

  it('a password change ends other sessions and gives this one a new token', async () => {
    const {token: other} = await labPortalService.login('lab', 'old-pass-1');
    const {token} = await labPortalService.changePassword('user-1', {
      currentPassword: 'old-pass-1',
      newPassword: 'new-pass-1',
    });
    expect((await open(other))?.statusCode).toBe(401);
    expect(await open(token)).toBeUndefined();
  });

  it('refuses a token issued before sessions carried the password version', async () => {
    const token = jwt.sign(
      {userId: 'user-1', labId: 'lab-1', type: 'LAB_PORTAL_CLIENT'},
      env.JWT_SECRET,
    );
    expect((await open(token))?.statusCode).toBe(401);
  });
});
