import {beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('@/db/query.js', () => ({query: vi.fn(), queryOne: vi.fn()}));

import {queryOne} from '@/db/query.js';
import {passwordVersionOf} from '@/modules/auth/passwordVersion.js';
import * as usersRepository from '@/modules/users/users.repository.js';

const PORTAL_ID = '44444444-4444-4444-8444-444444444444';

beforeEach(() => {
  vi.resetAllMocks();
});

describe('client-portal auth context', () => {
  it('maps a custom portal role to the restricted client_portal role, never admin', async () => {
    vi.mocked(queryOne).mockResolvedValue({
      id: PORTAL_ID,
      email: 'lab@example.com',
      role: 'Lab Staff',
      passwordHash: 'hash',
    });

    const ctx = await usersRepository.findClientPortalAuthContextById(PORTAL_ID);

    expect(ctx).toEqual({
      id: PORTAL_ID,
      email: 'lab@example.com',
      role: 'client_portal',
      rbacRole: 'Lab Staff',
      tokenVersion: 0,
      passwordVersion: passwordVersionOf('hash'),
    });
    // Only an active account resolves.
    expect(String(vi.mocked(queryOne).mock.calls[0]?.[0])).toContain("status = 'ACTIVE'");
  });

  it('does not resolve client_portals rows through the generic staff lookup', async () => {
    vi.mocked(queryOne).mockResolvedValue(null);

    await expect(usersRepository.findAuthContextById(PORTAL_ID)).resolves.toBeNull();
    const sqls = vi.mocked(queryOne).mock.calls.map(([sql]) => String(sql));
    expect(sqls.some((sql) => sql.includes('client_portals'))).toBe(false);
  });
});

describe('user accounts that are switched off', () => {
  const ID = '77777777-7777-4777-8777-777777777777';
  const withStatus = (status: string | null) =>
    vi.mocked(queryOne).mockImplementation(((sql: string) =>
      Promise.resolve(
        sql.includes('FROM user_accounts')
          ? {id: ID, email: 'd@example.com', role: 'doctor', status}
          : // Another table still holds an active login with the same id.
            {id: ID, email: 'd@example.com', role: 'doctor', tokenVersion: 0},
      )) as never);

  it.each(['INACTIVE', 'DELETED', 'inactive'])('do not resolve when %s, whatever other tables hold', async status => {
    withStatus(status);
    await expect(usersRepository.findAuthContextById(ID)).resolves.toBeNull();
  });

  it.each(['ACTIVE', 'active', null])('resolve when %s', async status => {
    withStatus(status);
    expect((await usersRepository.findAuthContextById(ID))?.role).toBe('doctor');
  });
});

describe('custom user-account roles', () => {
  const STAFF_ID = '66666666-6666-4666-8666-666666666666';

  function mockRows(accountRole: string, isSystemRole: boolean) {
    vi.mocked(queryOne).mockImplementation((async (sql: string) => {
      if (sql.includes('FROM user_accounts')) return {id: STAFF_ID, email: 'r@example.com', role: accountRole};
      if (sql.includes('FROM rbac_roles')) return {is_system_role: isSystemRole};
      return null;
    }) as never);
  }

  it('maps a custom role such as Receptionist to restricted staff, never admin', async () => {
    mockRows('Receptionist', false);
    const ctx = await usersRepository.findAuthContextById(STAFF_ID);
    expect(ctx?.role).toBe('staff');
    expect(ctx?.rbacRole).toBe('Receptionist');
  });

  it('keeps admin for real administrator role names', async () => {
    for (const name of ['admin', 'SUPER_ADMIN', 'Super Admin', 'Administrator']) {
      mockRows(name, false);
      expect((await usersRepository.findAuthContextById(STAFF_ID))?.role).toBe('admin');
    }
  });

  it('treats an RBAC role flagged as a system role as admin', async () => {
    mockRows('Operations Head', true);
    expect((await usersRepository.findAuthContextById(STAFF_ID))?.role).toBe('admin');
  });
});
