import {beforeEach, describe, expect, it, vi} from 'vitest';

const {poolQuery, poolConnect, resendPortalInvite} = vi.hoisted(() => ({
  poolQuery: vi.fn(),
  poolConnect: vi.fn(),
  resendPortalInvite: vi.fn(),
}));

vi.mock('@/db/pool.js', () => ({pool: {query: poolQuery, connect: poolConnect}}));
vi.mock('@/modules/lab_portal/lab_portal.service.js', () => ({
  labPortalService: {resendPortalInvite, createPortalAccount: vi.fn()},
}));
vi.mock('nodemailer', () => ({
  default: {createTransport: () => ({sendMail: vi.fn(async () => ({}))})},
}));

import {clientPortalsService} from '@/modules/client_portals/client_portals.service.js';

beforeEach(() => {
  poolQuery.mockReset();
  poolConnect.mockReset();
  resendPortalInvite.mockReset();
});

describe('client portal resend invite', () => {
  it('does not hold a pooled connection while awaiting the lab portal service', async () => {
    poolQuery.mockResolvedValue({rows: [{id: 'u1', lab_id: 'lab-1', email: 'l@x.com', username: 'lab'}]});
    let connectionsHeldDuringNestedCall = -1;
    resendPortalInvite.mockImplementation(async () => {
      connectionsHeldDuringNestedCall = poolConnect.mock.calls.length;
      return {success: true};
    });

    await clientPortalsService.resendInvite('u1');

    expect(resendPortalInvite).toHaveBeenCalledWith('lab-1', undefined);
    expect(connectionsHeldDuringNestedCall).toBe(0);
    expect(poolConnect).not.toHaveBeenCalled();
  });

  it('re-sends a legacy (non lab-linked) account its own invitation instead of 404', async () => {
    poolQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM lab_portal_users')) return {rows: []};
      if (sql.includes('UPDATE client_portals')) {
        return {rows: [{id: 'legacy-1', username: 'old@client.com', role: 'Client', portal_token: 'tok'}]};
      }
      return {rows: []};
    });

    const res = await clientPortalsService.resendInvite('legacy-1');

    expect(resendPortalInvite).not.toHaveBeenCalled();
    expect(res.email).toBe('old@client.com');
    expect(res.login_url).toContain('portal_token=tok');
  });
});

describe('legacy client-portal accounts', () => {
  it('copies admin_users portal accounts into client_portals before verifying a token', async () => {
    poolQuery.mockResolvedValue({rows: []});
    poolConnect.mockResolvedValue({
      query: vi.fn(async () => ({rows: [{id: 'legacy-1', email: 'old@client.com', role: 'Client', status: 'ACTIVE', is_system_role: false}]})),
      release: vi.fn(),
    });

    // Fresh module: the one-time copy is memoized per process.
    vi.resetModules();
    const fresh = await import('@/modules/client_portals/client_portals.service.js');
    const result = await fresh.clientPortalsService.verifyPortalToken('tok');

    const sqls = poolQuery.mock.calls.map(([sql]) => String(sql));
    expect(sqls.some((sql) => sql.includes('INSERT INTO client_portals') && sql.includes('FROM admin_users'))).toBe(true);
    expect(result).toMatchObject({valid: true, email: 'old@client.com'});
  });
});
