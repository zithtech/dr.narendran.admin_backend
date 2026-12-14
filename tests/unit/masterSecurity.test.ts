import argon2 from 'argon2';
import type { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockFindAuthContextById,
  mockPoolQuery,
  mockPoolConnect,
  mockTenantClientConnect,
  mockTenantClientEnd,
  mockTenantClientQuery,
  mockMigrate,
} = vi.hoisted(() => ({
  mockFindAuthContextById: vi.fn(),
  mockPoolQuery: vi.fn(),
  mockPoolConnect: vi.fn(),
  mockTenantClientConnect: vi.fn(),
  mockTenantClientEnd: vi.fn(),
  mockTenantClientQuery: vi.fn(),
  mockMigrate: vi.fn(),
}));

vi.mock('@/modules/users/users.repository.js', () => ({
  findAuthContextById: mockFindAuthContextById,
}));

vi.mock('@/db/pool.js', () => ({
  pool: {
    query: mockPoolQuery,
    connect: mockPoolConnect,
  },
}));

vi.mock('pg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pg')>();
  const MockClient = vi.fn().mockImplementation(function () {
    return {
      connect: mockTenantClientConnect,
      end: mockTenantClientEnd,
      query: mockTenantClientQuery,
    };
  });
  return {
    ...actual,
    default: {
      ...actual.default,
      Client: MockClient,
      escapeIdentifier: actual.default.escapeIdentifier,
    },
  };
});

vi.mock('node-pg-migrate', () => ({
  runner: mockMigrate,
}));

import { errorHandler } from '@/http/middleware/errorHandler.js';
import { signAccessToken, verifyAccessToken } from '@/modules/auth/tokens.js';
import { masterRouter } from '@/modules/master/master.routes.js';
import { masterService, validateDatabaseName } from '@/modules/master/master.service.js';
import { MASTER_ADMIN_ROLE } from '@/modules/users/users.types.js';

async function dispatchMasterRouter(
  method: string,
  url: string,
  options: { headers?: Record<string, string>; body?: Record<string, unknown> } = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url, 'http://localhost');
    const query: Record<string, string> = {};
    parsed.searchParams.forEach((v, k) => {
      query[k] = v;
    });

    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.headers || {})) {
      headers[k.toLowerCase()] = v;
    }

    const req = {
      method,
      url,
      originalUrl: url,
      path: parsed.pathname,
      headers,
      query,
      params: {},
      body: options.body || {},
    } as unknown as Request;

    let settled = false;
    const finish = (statusCode: number, body: unknown) => {
      if (!settled) {
        settled = true;
        resolve({ status: statusCode, body });
      }
    };

    const resObj = {
      statusCode: 200,
      headersSent: false,
      setHeader() {
        return resObj;
      },
      status(code: number) {
        resObj.statusCode = code;
        return resObj;
      },
      json(payload: unknown) {
        resObj.headersSent = true;
        finish(resObj.statusCode, payload);
        return resObj;
      },
      send(payload: unknown) {
        resObj.headersSent = true;
        finish(resObj.statusCode, payload);
        return resObj;
      },
    };
    const res = resObj as unknown as Response;

    const next: NextFunction = (err?: unknown) => {
      if (err) {
        errorHandler(err, req, res, () => {
          reject(err);
        });
        return;
      }
      if (!resObj.headersSent) {
        finish(404, { error: 'Not Found' });
      }
    };

    masterRouter(req, res, next);
  });
}

describe('Master routes authentication, master-admin role, and DB name safety', () => {
  const MASTER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const TENANT_ADMIN_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const DOCTOR_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const PATIENT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const TENANT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

  let masterToken: string;
  let tenantAdminToken: string;
  let doctorToken: string;
  let patientToken: string;
  let mockClientQuery: ReturnType<typeof vi.fn>;
  let mockClientRelease: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockClientQuery = vi.fn().mockResolvedValue({ rows: [] });
    mockClientRelease = vi.fn();
    mockPoolConnect.mockResolvedValue({
      query: mockClientQuery,
      release: mockClientRelease,
    });
    mockPoolQuery.mockResolvedValue({ rows: [] });
    mockTenantClientConnect.mockResolvedValue(undefined);
    mockTenantClientEnd.mockResolvedValue(undefined);
    mockTenantClientQuery.mockResolvedValue({ rows: [] });
    mockMigrate.mockResolvedValue([]);

    masterToken = signAccessToken({
      sub: MASTER_ID,
      email: 'master@drnarendran.com',
      role: MASTER_ADMIN_ROLE,
      tokenVersion: 0,
    });
    tenantAdminToken = signAccessToken({
      sub: TENANT_ADMIN_ID,
      email: 'clinicadmin@example.com',
      role: 'admin',
      tokenVersion: 0,
    });
    doctorToken = signAccessToken({
      sub: DOCTOR_ID,
      email: 'doc@example.com',
      role: 'doctor',
      tokenVersion: 0,
    });
    patientToken = signAccessToken({
      sub: PATIENT_ID,
      email: 'patient@example.com',
      role: 'patient',
      tokenVersion: 0,
    });

    mockFindAuthContextById.mockImplementation(async (id: string, expectedRole?: string) => {
      if (id === MASTER_ID && expectedRole === MASTER_ADMIN_ROLE) {
        return {
          id: MASTER_ID,
          email: 'master@drnarendran.com',
          role: 'admin',
          rbacRole: 'Super Admin',
          isMasterAdmin: true,
          tokenVersion: 0,
        };
      }
      if (id === TENANT_ADMIN_ID) {
        return {
          id: TENANT_ADMIN_ID,
          email: 'clinicadmin@example.com',
          role: 'admin',
          rbacRole: 'ADMIN',
          tokenVersion: 0,
        };
      }
      if (id === DOCTOR_ID) {
        return {
          id: DOCTOR_ID,
          email: 'doc@example.com',
          role: 'doctor',
          rbacRole: 'DOCTOR',
          tokenVersion: 0,
        };
      }
      if (id === PATIENT_ID) {
        return {
          id: PATIENT_ID,
          email: 'patient@example.com',
          role: 'patient',
          rbacRole: 'PATIENT',
          tokenVersion: 0,
        };
      }
      return null;
    });
  });

  it('keeps /login, /forgot-password, and /reset-password publicly accessible', async () => {
    const pwdHash = await argon2.hash('secret123');
    mockClientQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('COUNT(*) as count FROM master_admin_users')) {
        return { rows: [{ count: '1' }] };
      }
      if (sql.includes('FROM master_admin_users') && params?.[0] === 'master@drnarendran.com') {
        return {
          rows: [
            {
              id: MASTER_ID,
              name: 'Master Admin',
              email: 'master@drnarendran.com',
              role: 'Super Admin',
              status: 'ACTIVE',
              password_hash: pwdHash,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const loginRes = await dispatchMasterRouter('POST', '/login', {
      body: { email: 'master@drnarendran.com', password: 'secret123' },
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.token).toBeTypeOf('string');
    const decoded = verifyAccessToken(loginRes.body.token);
    expect(decoded.role).toBe(MASTER_ADMIN_ROLE);

    // Non-master user_accounts credentials must not work on /login (no fallback queries)
    const badLogin = await dispatchMasterRouter('POST', '/login', {
      body: { email: 'clinicdoc@example.com', password: 'secret123' },
    });
    expect(badLogin.status).toBe(401);

    const forgotRes = await dispatchMasterRouter('POST', '/forgot-password', {
      body: { email: 'unknown@example.com' },
    });
    expect(forgotRes.status).toBe(200);

    const resetRes = await dispatchMasterRouter('POST', '/reset-password', {
      body: { token: 'invalid-token', password: 'newpassword123' },
    });
    expect(resetRes.status).toBe(400);
  });

  it('returns 401 for all protected master endpoints when unauthenticated', async () => {
    const endpoints: Array<[string, string, Record<string, unknown>?]> = [
      ['GET', '/tenants'],
      ['POST', '/tenants', { tenantName: 'Test Clinic', databaseName: 'clinic_alpha' }],
      ['GET', `/tenants/${TENANT_ID}`],
      ['PUT', `/tenants/${TENANT_ID}`, { status: 'INACTIVE' }],
      ['DELETE', `/tenants/${TENANT_ID}`],
      ['GET', '/tenant-admins'],
      ['POST', '/tenant-admins', {}],
      ['PUT', `/tenant-admins/${TENANT_ADMIN_ID}/password`, { password: 'newpassword123' }],
      ['GET', '/admin-users'],
      ['POST', '/admin-users', {}],
      ['PUT', `/admin-users/${MASTER_ID}/password`, { password: 'newpassword123' }],
      ['DELETE', `/admin-users/${MASTER_ID}`],
    ];

    for (const [method, url, body] of endpoints) {
      const res = await dispatchMasterRouter(method, url, body ? { body } : {});
      expect(res.status, `${method} ${url}`).toBe(401);
    }
  });

  it('returns 403 for tenant admins, doctors, and patients on master endpoints', async () => {
    for (const token of [tenantAdminToken, doctorToken, patientToken]) {
      const listRes = await dispatchMasterRouter('GET', '/tenants', {
        headers: { authorization: `Bearer ${token}` },
      });
      const delRes = await dispatchMasterRouter('DELETE', `/tenants/${TENANT_ID}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const createAdminRes = await dispatchMasterRouter('POST', '/admin-users', {
        headers: { authorization: `Bearer ${token}` },
        body: {
          name: 'Evil',
          email: 'evil@example.com',
          password: 'password123',
          role: 'Super Admin',
        },
      });
      const resetAdminPwdRes = await dispatchMasterRouter(
        'PUT',
        `/tenant-admins/${TENANT_ADMIN_ID}/password`,
        {
          headers: { authorization: `Bearer ${token}` },
          body: { password: 'password123' },
        },
      );

      expect(listRes.status).toBe(403);
      expect(delRes.status).toBe(403);
      expect(createAdminRes.status).toBe(403);
      expect(resetAdminPwdRes.status).toBe(403);
    }
  });

  it('denies tenant accounts whose custom RBAC role is named like the platform role', async () => {
    const IMPOSTOR_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const impostorToken = signAccessToken({
      sub: IMPOSTOR_ID,
      email: 'staff@example.com',
      role: 'admin',
      tokenVersion: 0,
    });

    for (const rbacRole of ['master-admin', 'Master-Admin', ' MASTER-ADMIN ']) {
      mockFindAuthContextById.mockImplementation(async (id: string) =>
        id === IMPOSTOR_ID
          ? { id: IMPOSTOR_ID, email: 'staff@example.com', role: 'staff', rbacRole, tokenVersion: 0 }
          : null,
      );

      const listRes = await dispatchMasterRouter('GET', '/tenants', {
        headers: { authorization: `Bearer ${impostorToken}` },
      });
      const createAdminRes = await dispatchMasterRouter('POST', '/admin-users', {
        headers: { authorization: `Bearer ${impostorToken}` },
        body: { name: 'Evil', email: 'evil@example.com', password: 'password123', role: 'Super Admin' },
      });

      expect(listRes.status, rbacRole).toBe(403);
      expect(createAdminRes.status, rbacRole).toBe(403);
    }
  });

  it('allows authenticated master-admin users to access protected master routes', async () => {
    mockClientQuery.mockResolvedValueOnce({
      rows: [{ id: TENANT_ID, tenant_name: 'Clinic A', database_name: 'clinic_a' }],
    });

    const res = await dispatchMasterRouter('GET', '/tenants', {
      headers: { authorization: `Bearer ${masterToken}` },
    });
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
  });

  it('rejects invalid or protected database names and quotes valid ones with pg.escapeIdentifier', async () => {
    const invalidNames = [
      '',
      'a',
      'Upper_Case',
      '1starts_with_digit',
      'has-hyphen',
      'bad"; DROP DATABASE postgres; --',
      'a'.repeat(64),
      'postgres',
      'template0',
      'template1',
    ];

    for (const badName of invalidNames) {
      expect(() => validateDatabaseName(badName)).toThrow();

      const createRes = await dispatchMasterRouter('POST', '/tenants', {
        headers: { authorization: `Bearer ${masterToken}` },
        body: {
          tenantName: 'Malicious Clinic',
          databaseName: badName,
          status: 'ACTIVE',
        },
      });
      expect(createRes.status, `POST /tenants with "${badName}"`).toBe(400);
    }

    // Valid name passes validation, creates database using quoted identifier
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO tenants')) {
        return { rows: [{ id: TENANT_ID }] };
      }
      return { rows: [] };
    });

    const okCreate = await dispatchMasterRouter('POST', '/tenants', {
      headers: { authorization: `Bearer ${masterToken}` },
      body: {
        tenantName: 'Clinic Alpha',
        databaseName: 'clinic_alpha_01',
        status: 'ACTIVE',
      },
    });
    expect(okCreate.status).toBe(201);
    const createDbCall = mockTenantClientQuery.mock.calls.find(([sql]) =>
      String(sql).includes('CREATE DATABASE'),
    );
    expect(createDbCall?.[0]).toBe('CREATE DATABASE "clinic_alpha_01"');

    // deleteTenant rejects invalid/poisoned stored database_name BEFORE DELETE/DROP
    mockClientQuery.mockReset();
    mockClientQuery.mockResolvedValueOnce({
      rows: [{ database_name: 'bad"; DROP DATABASE postgres; --', tenant_name: 'Poison' }],
    });
    const badDel = await dispatchMasterRouter('DELETE', `/tenants/${TENANT_ID}`, {
      headers: { authorization: `Bearer ${masterToken}` },
    });
    expect(badDel.status).toBe(400);
    expect(mockClientQuery).toHaveBeenCalledTimes(1);

    // deleteTenant drops valid tenant DB using quoted pg.escapeIdentifier
    mockClientQuery.mockReset();
    mockClientQuery.mockResolvedValueOnce({
      rows: [{ database_name: 'clinic_alpha_01', tenant_name: 'Clinic Alpha' }],
    });
    mockClientQuery.mockResolvedValue({ rows: [] });
    const okDel = await masterService.deleteTenant(TENANT_ID);
    expect(okDel).toEqual({ success: true });
    const dropDbCall = mockTenantClientQuery.mock.calls.find(([sql]) =>
      String(sql).includes('DROP DATABASE'),
    );
    expect(dropDbCall?.[0]).toBe('DROP DATABASE IF EXISTS "clinic_alpha_01"');
  });

  describe('tenant provisioning runs on the owner connection, with cleanup', () => {
    const runtimeSql = () => mockClientQuery.mock.calls.map(([sql]) => String(sql));
    const ownerSql = () => mockTenantClientQuery.mock.calls.map(([sql]) => String(sql));

    beforeEach(() => {
      mockClientQuery.mockImplementation(async (sql: string) =>
        sql.includes('INSERT INTO tenants') ? { rows: [{ id: 42 }] } : { rows: [] },
      );
    });

    it('creates the database as the owner, never through the runtime pool, and registers the tenant last', async () => {
      const order: string[] = [];
      mockTenantClientQuery.mockImplementation(async (sql: string) => {
        if (sql.startsWith('CREATE DATABASE')) order.push('create-db');
        return { rows: [] };
      });
      mockMigrate.mockImplementation(async () => {
        order.push('migrate');
        return [];
      });
      mockClientQuery.mockImplementation(async (sql: string) => {
        if (sql.includes('INSERT INTO tenants')) {
          order.push('insert-tenant');
          return { rows: [{ id: 42 }] };
        }
        return { rows: [] };
      });

      const result = await masterService.createTenant('Clinic Beta', 'clinic_beta', 'ACTIVE');

      expect(result).toMatchObject({ tenantId: 42, databaseName: 'clinic_beta' });
      expect(order).toEqual(['create-db', 'migrate', 'insert-tenant']);
      expect(ownerSql()).toContain('CREATE DATABASE "clinic_beta"');
      expect(runtimeSql().some((sql) => /CREATE DATABASE|DROP DATABASE/.test(sql))).toBe(false);
    });

    it('leaves no tenant row when CREATE DATABASE is refused', async () => {
      mockTenantClientQuery.mockImplementation(async (sql: string) => {
        if (sql.startsWith('CREATE DATABASE')) {
          throw Object.assign(new Error('permission denied to create database'), { code: '42501' });
        }
        return { rows: [] };
      });

      await expect(masterService.createTenant('Clinic Gamma', 'clinic_gamma', 'ACTIVE')).rejects.toThrow(
        /permission denied to create database/,
      );
      expect(runtimeSql().some((sql) => sql.includes('INSERT INTO tenants'))).toBe(false);
      expect(mockMigrate).not.toHaveBeenCalled();
    });

    it('drops the new database and registers nothing when migrations fail', async () => {
      mockMigrate.mockRejectedValueOnce(new Error('migration 003 failed'));

      await expect(masterService.createTenant('Clinic Delta', 'clinic_delta', 'ACTIVE')).rejects.toThrow(
        /Tenant database schema setup failed: migration 003 failed/,
      );
      expect(ownerSql()).toContain('DROP DATABASE IF EXISTS "clinic_delta"');
      expect(runtimeSql().some((sql) => sql.includes('INSERT INTO tenants'))).toBe(false);
    });

    it('drops the new database when the tenant row cannot be written', async () => {
      mockClientQuery.mockImplementation(async (sql: string) => {
        if (sql.includes('INSERT INTO tenants')) {
          throw Object.assign(new Error('duplicate key'), {
            code: '23505',
            constraint: 'tenants_database_name_key',
          });
        }
        return { rows: [] };
      });

      await expect(masterService.createTenant('Clinic Eps', 'clinic_eps', 'ACTIVE')).rejects.toThrow(
        /already exists/,
      );
      expect(ownerSql()).toContain('DROP DATABASE IF EXISTS "clinic_eps"');
    });

    it('reports an existing PostgreSQL database as a conflict without creating anything', async () => {
      mockTenantClientQuery.mockImplementation(async (sql: string) =>
        sql.includes('FROM pg_database') ? { rows: [{ '?column?': 1 }] } : { rows: [] },
      );

      await expect(masterService.createTenant('Clinic Zeta', 'clinic_zeta', 'ACTIVE')).rejects.toThrow(
        /already exists on the server/,
      );
      expect(ownerSql().some((sql) => sql.startsWith('CREATE DATABASE'))).toBe(false);
      expect(ownerSql().some((sql) => sql.startsWith('DROP DATABASE'))).toBe(false);
    });
  });
});
