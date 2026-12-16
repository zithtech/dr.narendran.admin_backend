import argon2 from 'argon2';
import type {Request, Response} from 'express';
import {beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

const {mockClientQuery, mockResolveHomeTenantId} = vi.hoisted(() => ({
  mockClientQuery: vi.fn(),
  mockResolveHomeTenantId: vi.fn(),
}));

vi.mock('@/db/pool.js', () => ({
  pool: {
    connect: vi.fn(() =>
      Promise.resolve({query: mockClientQuery, release: vi.fn()}),
    ),
    query: vi.fn(),
  },
}));
vi.mock('@/modules/tenant/currentTenant.js', () => ({
  resolveHomeTenantId: mockResolveHomeTenantId,
}));
vi.mock('@/modules/settings/settings.service.js', () => ({
  settingsService: {getSettings: vi.fn(() => Promise.resolve(null))},
}));
vi.mock('@/modules/onboarding/onboardingEmail.service.js', () => ({
  scheduleOnboardingEmail: vi.fn(),
}));

import {verifyAccessToken} from '@/modules/auth/tokens.js';
import {TenantAuthController} from '@/modules/tenant/tenant.auth.controller.js';
import {tenantAuthService} from '@/modules/tenant/tenant.auth.service.js';

const HOME_TENANT = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';

let hashOf: {secret: string; other: string};

beforeAll(async () => {
  hashOf = {
    secret: await argon2.hash('Secret#123'),
    other: await argon2.hash('Other#456'),
  };
});

/** Only the given table answers the username lookup. */
function onlyTable(table: string, rows: Record<string, unknown>[]) {
  mockClientQuery.mockImplementation((sql: string) =>
    Promise.resolve(
      String(sql).includes(`FROM ${table}`) ? {rows} : {rows: []},
    ),
  );
}

function tenantAdmin(
  id: string,
  tenantId: string,
  hash: string,
  status = 'ACTIVE',
) {
  return {
    id,
    username: 'clinicadmin',
    password_hash: hash,
    role: 'ADMIN',
    status,
    tenant_id: tenantId,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockResolveHomeTenantId.mockResolvedValue(HOME_TENANT);
});

describe('central admin login binds the account’s own tenant', () => {
  it('a central tenant-admin account gets its own tenant, not the home tenant', async () => {
    onlyTable('tenant_admin_master_login', [
      tenantAdmin('ta-b', TENANT_B, hashOf.secret),
    ]);

    const account = await tenantAuthService.adminLogin(
      'clinicadmin',
      'Secret#123',
    );
    expect(account).toMatchObject({id: 'ta-b', tenantId: TENANT_B});
  });

  it('picks the tenant whose password matches when the username exists at several tenants', async () => {
    onlyTable('tenant_admin_master_login', [
      tenantAdmin('ta-b', TENANT_B, hashOf.other),
      tenantAdmin('ta-c', TENANT_C, hashOf.secret),
    ]);

    const account = await tenantAuthService.adminLogin(
      'clinicadmin',
      'Secret#123',
    );
    expect(account).toMatchObject({id: 'ta-c', tenantId: TENANT_C});
  });

  it('refuses an ambiguous match instead of guessing a tenant', async () => {
    onlyTable('tenant_admin_master_login', [
      tenantAdmin('ta-b', TENANT_B, hashOf.secret),
      tenantAdmin('ta-c', TENANT_C, hashOf.secret),
    ]);

    await expect(
      tenantAuthService.adminLogin('clinicadmin', 'Secret#123'),
    ).rejects.toThrow('Invalid credentials');
  });

  it('refuses an inactive tenant-admin account', async () => {
    onlyTable('tenant_admin_master_login', [
      tenantAdmin('ta-b', TENANT_B, hashOf.secret, 'INACTIVE'),
    ]);

    await expect(
      tenantAuthService.adminLogin('clinicadmin', 'Secret#123'),
    ).rejects.toThrow('Account is inactive');
  });

  it('accounts stored in this database keep the home tenant', async () => {
    onlyTable('admin_users', [
      {
        id: 'au-1',
        username: 'root',
        password_hash: hashOf.secret,
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
      },
    ]);

    const account = await tenantAuthService.adminLogin('root', 'Secret#123');
    expect(account).toMatchObject({id: 'au-1', tenantId: null});
  });

  it('the issued token carries the account’s tenant', async () => {
    onlyTable('tenant_admin_master_login', [
      tenantAdmin('ta-b', TENANT_B, hashOf.secret),
    ]);
    let body: any;
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn((payload: unknown) => {
        body = payload;
      }),
    };

    await TenantAuthController.adminLogin(
      {
        body: {username: 'clinicadmin', password: 'Secret#123'},
        get: () => undefined,
      } as unknown as Request,
      res as unknown as Response,
    );

    expect(body?.token).toBeTypeOf('string');
    expect(verifyAccessToken(body.token).tenantId).toBe(TENANT_B);
  });

  it('the issued token carries the home tenant for a local account', async () => {
    onlyTable('admin_users', [
      {
        id: 'au-1',
        username: 'root',
        password_hash: hashOf.secret,
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
      },
    ]);
    let body: any;
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn((payload: unknown) => {
        body = payload;
      }),
    };

    await TenantAuthController.adminLogin(
      {
        body: {username: 'root', password: 'Secret#123'},
        get: () => undefined,
      } as unknown as Request,
      res as unknown as Response,
    );

    expect(verifyAccessToken(body.token).tenantId).toBe(HOME_TENANT);
  });
});
