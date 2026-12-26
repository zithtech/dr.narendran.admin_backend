import {beforeEach, describe, expect, it, vi} from 'vitest';

const {mockQuery, mockRelease, mockSendMail} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockRelease: vi.fn(),
  mockSendMail: vi.fn().mockResolvedValue({messageId: 'msg-1'}),
}));

vi.mock('@/config/env.js', async () => {
  const actual =
    await vi.importActual<typeof import('@/config/env.js')>('@/config/env.js');
  return {
    env: {
      ...actual.env,
      IS_PRODUCTION: true,
      APP_URL: 'https://hms.example',
      CLIENT_PORTAL_BASE_URL: 'https://client.example',
      PROD_APP_URL: undefined,
      CLIENT_APP_URL: undefined,
      FRONTEND_URL: undefined,
      HMS_PORTAL_URL: '',
      LOCAL_APP_URL: undefined,
      CORS_ORIGIN_LIST: ['https://hms.example', 'https://client.example'],
      TRUST_PROXY_HOPS: 0,
    },
  };
});

vi.mock('@/db/pool.js', () => ({
  pool: {
    connect: vi.fn(async () => ({query: mockQuery, release: mockRelease})),
    query: mockQuery,
  },
}));
vi.mock('@/db/tenant-pool.js', () => ({getTenantPool: vi.fn()}));
vi.mock('@/modules/settings/settings.service.js', () => ({
  settingsService: {getSettings: vi.fn().mockResolvedValue(null)},
}));
vi.mock('nodemailer', () => {
  const createTransport = vi.fn(() => ({sendMail: mockSendMail}));
  return {createTransport, default: {createTransport}};
});

import {clientPasswordResetService} from '@/modules/client_portals/client_password_reset.service.js';
import {tenantAuthService} from '@/modules/tenant/tenant.auth.service.js';

type Row = Record<string, unknown>;
/** Answers each query by its SQL; anything unmatched returns no rows. */
function routeQueries(routes: [RegExp, Row[]][]) {
  mockQuery.mockImplementation(async (sql: string) => {
    const hit = routes.find(([pattern]) => pattern.test(sql));
    const rows = hit ? hit[1] : [];
    return {rows, rowCount: rows.length || (/^\s*UPDATE/i.test(sql) ? 1 : 0)};
  });
}
const calls = (pattern: RegExp) =>
  mockQuery.mock.calls.filter(([sql]) => pattern.test(String(sql)));

const future = new Date(Date.now() + 10 * 60 * 1000).toISOString();
const STRONG = 'NewPass#2026';

describe('Client Portal forgot password', () => {
  beforeEach(() => vi.clearAllMocks());

  it('emails a /client/reset-password link for a lab portal account, from the request origin', async () => {
    routeQueries([
      [
        /FROM lab_portal_users u/,
        [
          {
            id: 'lab-user-1',
            email: 'Lab@Example.com',
            username: 'labuser',
            lab_name: 'Raj Lab',
          },
        ],
      ],
    ]);

    const result = await clientPasswordResetService.requestPasswordReset(
      'lab@example.com',
      {
        requestOrigin: 'https://client.example',
      },
    );

    expect(result.message).toMatch(/Client Portal account/);
    const insert = calls(/INSERT INTO password_reset_tokens/)[0];
    expect(insert?.[1]).toEqual([
      'lab@example.com',
      expect.any(String),
      'lab-user-1',
      'lab_portal_users',
      expect.any(Date),
    ]);
    // Only earlier Client Portal links are cancelled, never Admin Portal ones.
    const cancel = calls(/UPDATE password_reset_tokens SET used = true/)[0];
    expect(cancel?.[0]).toMatch(/account_table = ANY/);
    expect(cancel?.[1]).toEqual([
      'lab@example.com',
      ['lab_portal_users', 'client_portals'],
    ]);

    const mail = mockSendMail.mock.calls[0]?.[0] as {to: string; text: string};
    expect(mail.to).toBe('Lab@Example.com');
    const token = insert?.[1]?.[1] as string;
    expect(mail.text).toContain(
      `https://client.example/client/reset-password?token=${token}`,
    );
    expect(mail.text).not.toContain('https://client.example/reset-password?');
  });

  it('falls back to CLIENT_PORTAL_BASE_URL when the origin is not allowed', async () => {
    routeQueries([
      [
        /FROM lab_portal_users u/,
        [{id: 'u1', email: 'lab@example.com', username: 'l', lab_name: null}],
      ],
    ]);
    await clientPasswordResetService.requestPasswordReset('lab@example.com', {
      requestOrigin: 'https://evil.example',
    });
    const mail = mockSendMail.mock.calls[0]?.[0] as {text: string};
    expect(mail.text).toContain(
      'https://client.example/client/reset-password?token=',
    );
    expect(mail.text).not.toContain('evil.example');
  });

  it('issues a client_portals token for a partner account', async () => {
    routeQueries([
      [
        /FROM client_portals cp/,
        [
          {
            id: 'cp-1',
            username: 'partner@example.com',
            role: 'PARTNER',
            is_system_role: false,
          },
        ],
      ],
    ]);
    await clientPasswordResetService.requestPasswordReset(
      'partner@example.com',
    );
    expect(calls(/INSERT INTO password_reset_tokens/)[0]?.[1]?.[3]).toBe(
      'client_portals',
    );
  });

  it('sends nothing for an unknown email or an administrator client_portals account, with the same answer', async () => {
    routeQueries([]);
    const unknown =
      await clientPasswordResetService.requestPasswordReset(
        'nobody@example.com',
      );

    routeQueries([
      [
        /FROM client_portals cp/,
        [
          {
            id: 'cp-2',
            username: 'root@example.com',
            role: 'SUPER_ADMIN',
            is_system_role: true,
          },
        ],
      ],
    ]);
    const admin =
      await clientPasswordResetService.requestPasswordReset('root@example.com');

    expect(admin.message).toBe(unknown.message);
    expect(calls(/INSERT INTO password_reset_tokens/)).toHaveLength(0);
    expect(mockSendMail).not.toHaveBeenCalled();
  });
});

describe('Client Portal reset links and Admin Portal reset links stay apart', () => {
  beforeEach(() => vi.clearAllMocks());

  const clientToken = {
    id: 't1',
    email: 'lab@example.com',
    user_id: 'lab-user-1',
    account_table: 'lab_portal_users',
    expires_at: future,
    used: false,
  };
  const adminToken = {
    id: 't2',
    email: 'admin@example.com',
    user_id: 'admin-1',
    account_table: 'admin_users',
    expires_at: future,
    used: false,
  };

  it('the client endpoint accepts a client token and refuses an admin one', async () => {
    routeQueries([[/FROM password_reset_tokens/, [clientToken]]]);
    await expect(
      clientPasswordResetService.verifyResetToken('tok'),
    ).resolves.toEqual({valid: true, email: 'lab@example.com'});

    routeQueries([[/FROM password_reset_tokens/, [adminToken]]]);
    const result = await clientPasswordResetService.verifyResetToken('tok');
    expect(result.valid).toBe(false);
  });

  it('resets only the lab account the link was issued for and clears must_change_password', async () => {
    routeQueries([[/FROM password_reset_tokens/, [clientToken]]]);
    await clientPasswordResetService.resetPasswordWithToken('tok', STRONG);

    const update = calls(/UPDATE lab_portal_users/)[0];
    expect(update?.[0]).toMatch(/must_change_password = false/);
    expect(update?.[0]).toMatch(/WHERE id = \$2/);
    expect(update?.[1]?.[1]).toBe('lab-user-1');
    expect(
      calls(/UPDATE (admin_users|user_accounts|users|master_admin_users)/),
    ).toHaveLength(0);
    expect(calls(/^COMMIT$/)).toHaveLength(1);
  });

  it('the client endpoint never changes a password with an admin token', async () => {
    routeQueries([[/FROM password_reset_tokens/, [adminToken]]]);
    await expect(
      clientPasswordResetService.resetPasswordWithToken('tok', STRONG),
    ).rejects.toThrow(/invalid/i);
    expect(
      calls(
        /UPDATE (lab_portal_users|client_portals|admin_users|user_accounts)/,
      ),
    ).toHaveLength(0);
    expect(calls(/^ROLLBACK$/)).toHaveLength(1);
  });

  it('rejects a weak password before touching the database', async () => {
    await expect(
      clientPasswordResetService.resetPasswordWithToken('tok', 'weak'),
    ).rejects.toThrow(/at least 8/);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('the admin endpoints refuse a client token, and never reset admin tables with it', async () => {
    routeQueries([[/FROM password_reset_tokens/, [clientToken]]]);
    const verify = await tenantAuthService.verifyResetToken('tok');
    expect(verify.valid).toBe(false);
    expect(verify.error).toMatch(/Client Portal/);

    await expect(
      tenantAuthService.resetPasswordWithToken('tok', STRONG),
    ).rejects.toThrow(/Client Portal/);
    expect(
      calls(
        /UPDATE (admin_users|user_accounts|users|master_admin_users|tenant_admin_master_login)/,
      ),
    ).toHaveLength(0);
  });

  it('an admin reset request keeps a pending Client Portal link for the same email working', async () => {
    routeQueries([
      [
        /FROM admin_users WHERE/,
        [{id: 'admin-1', username: 'shared@example.com', name: 'Admin'}],
      ],
    ]);
    await tenantAuthService.requestPasswordReset('shared@example.com', {
      requestOrigin: 'https://hms.example',
    });

    const cancel = calls(/UPDATE password_reset_tokens SET used = true/)[0];
    expect(cancel?.[0]).toMatch(/NOT \(account_table = ANY/);
    const mail = mockSendMail.mock.calls[0]?.[0] as {text: string};
    expect(mail.text).toMatch(/https:\/\/hms\.example\/reset-password\?token=/);
    expect(mail.text).not.toContain('/client/reset-password');
  });
});
