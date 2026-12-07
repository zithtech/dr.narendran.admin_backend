import {beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('@/db/query.js', () => ({query: vi.fn(), queryOne: vi.fn()}));

import {queryOne} from '@/db/query.js';
import * as usersRepository from '@/modules/users/users.repository.js';

const PORTAL_ID = '44444444-4444-4444-8444-444444444444';

beforeEach(() => {
  vi.resetAllMocks();
});

describe('client-portal auth context', () => {
  it('maps a custom portal role to the restricted client_portal role, never admin', async () => {
    vi.mocked(queryOne).mockResolvedValue({id: PORTAL_ID, email: 'lab@example.com', role: 'Lab Staff'});

    const ctx = await usersRepository.findClientPortalAuthContextById(PORTAL_ID);

    expect(ctx).toEqual({
      id: PORTAL_ID,
      email: 'lab@example.com',
      role: 'client_portal',
      rbacRole: 'Lab Staff',
      tokenVersion: 0,
    });
  });

  it('does not resolve client_portals rows through the generic staff lookup', async () => {
    vi.mocked(queryOne).mockResolvedValue(null);

    await expect(usersRepository.findAuthContextById(PORTAL_ID)).resolves.toBeNull();
    const sqls = vi.mocked(queryOne).mock.calls.map(([sql]) => String(sql));
    expect(sqls.some((sql) => sql.includes('client_portals'))).toBe(false);
  });
});
