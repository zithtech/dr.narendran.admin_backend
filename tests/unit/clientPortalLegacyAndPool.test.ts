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

import {
  clientPortalsService,
  LEGACY_CLIENT_PORTAL_COPY_SQL,
} from '@/modules/client_portals/client_portals.service.js';

const LEGACY_SQL = () => LEGACY_CLIENT_PORTAL_COPY_SQL;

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

describe('deleting a legacy client-portal account', () => {
  function fakeClient(deletedRows: Array<{id: string; portal_token: string | null}>) {
    const sqls: Array<[string, unknown[] | undefined]> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      sqls.push([sql, params]);
      if (sql.includes('DELETE FROM lab_portal_users')) return {rows: [], rowCount: 0};
      if (sql.includes('DELETE FROM client_portals')) return {rows: deletedRows, rowCount: deletedRows.length};
      if (sql.includes('information_schema.columns')) return {rows: [{}], rowCount: 1};
      return {rows: [], rowCount: 1};
    });
    return {client: {query, release: vi.fn()}, sqls};
  }

  it('retires the admin_users source in the same transaction so it cannot be copied back', async () => {
    poolQuery.mockResolvedValue({rows: []});
    const {client, sqls} = fakeClient([{id: 'legacy-1', portal_token: 'tok-1'}]);
    poolConnect.mockResolvedValue(client);

    await expect(clientPortalsService.delete('legacy-1')).resolves.toBe(true);

    const order = sqls.map(([sql]) => sql.trim().split(/\s+/).slice(0, 3).join(' '));
    const begin = order.indexOf('BEGIN');
    const del = sqls.findIndex(([sql]) => sql.includes('DELETE FROM client_portals'));
    const retire = sqls.findIndex(([sql]) => sql.includes('UPDATE admin_users SET portal_token = NULL'));
    const commit = order.indexOf('COMMIT');
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(begin).toBeLessThan(del);
    expect(del).toBeLessThan(retire);
    expect(retire).toBeLessThan(commit);
    // Matched by the preserved id and by the preserved invitation token.
    expect(sqls[retire]![1]).toEqual(['legacy-1', 'tok-1']);
    // The copy only takes rows WITH a portal_token, so a retired source is never re-copied.
    expect(LEGACY_SQL()).toContain('au.portal_token IS NOT NULL');
  });

  it('rolls back and 404s when the account does not exist', async () => {
    poolQuery.mockResolvedValue({rows: []});
    const {client, sqls} = fakeClient([]);
    poolConnect.mockResolvedValue(client);

    await expect(clientPortalsService.delete('missing')).rejects.toThrow(/not found/i);
    expect(sqls.some(([sql]) => sql === 'ROLLBACK')).toBe(true);
    expect(sqls.some(([sql]) => sql.includes('UPDATE admin_users'))).toBe(false);
  });
});
