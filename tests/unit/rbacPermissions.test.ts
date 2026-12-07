import type { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockQuery, mockRelease, mockConnect } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockRelease: vi.fn(),
  mockConnect: vi.fn(),
}));

vi.mock('@/db/pool.js', () => ({
  pool: {
    connect: mockConnect,
    query: mockQuery,
  },
}));

import { ForbiddenError } from '@/http/errors.js';
import { requirePermission } from '@/http/middleware/rbac.middleware.js';
import { rbacService } from '@/modules/rbac/rbac.service.js';

describe('RBAC Service & Middleware Permission Enforcement', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockQuery.mockReset();
    mockRelease.mockReset();
    mockConnect.mockReset();
    mockConnect.mockResolvedValue({
      query: mockQuery,
      release: mockRelease,
    });
  });

  it('returns exact saved DB permissions for persisted DOCTOR role without overriding', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ name: 'DOCTOR', description: 'Clinician', is_system_role: false }],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            module_slug: 'AVAILABILITY',
            can_read: true,
            can_write: false,
            can_delete: false,
          },
        ],
      });

    const role = await rbacService.getRoleByName('DOCTOR');

    expect(role.name).toBe('DOCTOR');
    expect(role.permissions).toEqual([
      {
        module_slug: 'AVAILABILITY',
        can_read: true,
        can_write: false,
        can_create: false,
        can_update: false,
        can_delete: false,
        can_manage: false,
      },
    ]);
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it('persists explicit false and granular 5-option permission rows in updateRole instead of skipping them', async () => {
    const executedQueries: Array<{ sql: string; params: unknown[] | undefined }> = [];

    mockQuery.mockImplementation((sql: string, params?: unknown[]) => {
      executedQueries.push({ sql, params });
      if (sql.includes('SELECT name, is_system_role FROM rbac_roles')) {
        return Promise.resolve({
          rows: [{ name: 'DOCTOR', is_system_role: false }],
        });
      }
      if (sql.includes('FROM rbac_role_permissions WHERE LOWER(role_name)')) {
        return Promise.resolve({
          rows: [
            {
              module_slug: 'AVAILABILITY',
              can_read: true,
              can_write: true,
              can_create: true,
              can_update: false,
              can_delete: false,
              can_manage: false,
            },
            {
              module_slug: 'LABS',
              can_read: false,
              can_write: false,
              can_create: false,
              can_update: false,
              can_delete: false,
              can_manage: false,
            },
          ],
        });
      }
      return Promise.resolve({ rows: [] });
    });

    await rbacService.updateRole('DOCTOR', {
      name: 'DOCTOR',
      description: 'Updated doctor permissions',
      permissions: [
        {
          module_slug: 'AVAILABILITY',
          can_read: true,
          can_create: true,
          can_update: false,
          can_delete: false,
          can_manage: false,
        },
        {
          module_slug: 'LABS',
          can_read: false,
          can_create: false,
          can_update: false,
          can_delete: false,
          can_manage: false,
        },
      ],
    });

    const insertCalls = executedQueries.filter((q) =>
      q.sql.includes('INSERT INTO rbac_role_permissions')
    );

    expect(insertCalls).toHaveLength(2);
    expect(insertCalls[0]?.params).toEqual(['DOCTOR', 'AVAILABILITY', true, true, false, true, false, false]);
    expect(insertCalls[1]?.params).toEqual(['DOCTOR', 'LABS', false, false, false, false, false, false]);
  });

  it('hasPermission strictly distinguishes create, read, update, delete, and manage flags', async () => {
    vi.spyOn(rbacService, 'getEffectiveAccess').mockResolvedValue({
      roleName: 'Doctor',
      portalType: 'DOCTOR',
      fullAccess: false,
      modules: [],
      knownModules: [],
      permissions: [
        {
          module_slug: 'AVAILABILITY',
          can_read: true,
          can_create: true,
          can_update: false,
          can_write: true,
          can_delete: false,
          can_manage: false,
        },
        {
          module_slug: 'DOCTORS',
          can_read: false,
          can_create: false,
          can_update: false,
          can_delete: false,
          can_manage: true,
        },
      ],
    });

    await expect(rbacService.hasPermission('Doctor', 'AVAILABILITY', 'read')).resolves.toBe(true);
    await expect(rbacService.hasPermission('Doctor', 'AVAILABILITY', 'create')).resolves.toBe(true);
    await expect(rbacService.hasPermission('Doctor', 'AVAILABILITY', 'update')).resolves.toBe(false);
    await expect(rbacService.hasPermission('Doctor', 'AVAILABILITY', 'delete')).resolves.toBe(false);
    await expect(rbacService.hasPermission('Doctor', 'AVAILABILITY', 'manage')).resolves.toBe(false);

    // can_manage grants full management across all 5 actions
    await expect(rbacService.hasPermission('Doctor', 'DOCTORS', 'create')).resolves.toBe(true);
    await expect(rbacService.hasPermission('Doctor', 'DOCTORS', 'read')).resolves.toBe(true);
    await expect(rbacService.hasPermission('Doctor', 'DOCTORS', 'update')).resolves.toBe(true);
    await expect(rbacService.hasPermission('Doctor', 'DOCTORS', 'delete')).resolves.toBe(true);
    await expect(rbacService.hasPermission('Doctor', 'DOCTORS', 'manage')).resolves.toBe(true);

    await expect(rbacService.hasPermission('Doctor', 'PHARMACY', 'read')).resolves.toBe(false);
  });

  it('explicit module permissions override alternateSlugs and doctor defaults', async () => {
    vi.spyOn(rbacService, 'getEffectiveAccess').mockResolvedValue({
      roleName: 'Doctor',
      portalType: 'DOCTOR',
      fullAccess: false,
      modules: [],
      knownModules: [],
      permissions: [
        {
          module_slug: 'DOCTORS',
          can_read: true,
          can_create: true,
          can_update: true,
          can_delete: true,
          can_manage: true,
        },
        {
          module_slug: 'ALLIANCE_DOCTORS',
          can_read: true,
          can_create: false,
          can_update: false,
          can_delete: false,
          can_manage: false,
        },
        {
          module_slug: 'PRESCRIPTIONS',
          can_read: true,
          can_create: false,
          can_update: false,
          can_delete: false,
          can_manage: false,
        },
      ],
    });

    await expect(
      rbacService.hasPermission('Doctor', 'ALLIANCE_DOCTORS', 'read', ['DOCTORS', 'HOSPITALS']),
    ).resolves.toBe(true);
    await expect(
      rbacService.hasPermission('Doctor', 'ALLIANCE_DOCTORS', 'create', ['DOCTORS', 'HOSPITALS']),
    ).resolves.toBe(false);
    await expect(
      rbacService.hasPermission('Doctor', 'ALLIANCE_DOCTORS', 'update', ['DOCTORS', 'HOSPITALS']),
    ).resolves.toBe(false);
    await expect(
      rbacService.hasPermission('Doctor', 'ALLIANCE_DOCTORS', 'delete', ['DOCTORS', 'HOSPITALS']),
    ).resolves.toBe(false);
    await expect(
      rbacService.hasPermission('Doctor', 'ALLIANCE_DOCTORS', 'manage', ['DOCTORS', 'HOSPITALS']),
    ).resolves.toBe(false);

    // Explicit read-only on clinical module overrides doctor clinical fallback
    await expect(rbacService.hasPermission('Doctor', 'PRESCRIPTIONS', 'read')).resolves.toBe(true);
    await expect(rbacService.hasPermission('Doctor', 'PRESCRIPTIONS', 'create')).resolves.toBe(false);
  });

  describe('Default Modules merged with RBAC permissions', () => {
    /** Mocks the three reads getEffectiveAccess performs (role, RBAC rows, portal config). */
    function mockAccessQueries(opts: {
      role: { name: string; is_system_role: boolean } | null;
      allRoles?: Array<{ name: string; is_system_role: boolean }>;
      rbacRows?: Array<Record<string, unknown>>;
      portalRows?: Array<{ module_slug: string; is_mandatory: boolean; is_enabled: boolean }>;
    }) {
      mockQuery.mockImplementation((sql: string) => {
        if (sql.includes('FROM rbac_roles WHERE LOWER(name)')) {
          return Promise.resolve({ rows: opts.role ? [opts.role] : [] });
        }
        if (sql.includes('FROM rbac_roles ORDER BY')) {
          return Promise.resolve({ rows: opts.allRoles ?? [] });
        }
        if (sql.includes('FROM rbac_role_permissions WHERE LOWER(role_name)')) {
          return Promise.resolve({ rows: opts.rbacRows ?? [] });
        }
        if (sql.includes('FROM portal_module_configs WHERE portal_type')) {
          return Promise.resolve({ rows: opts.portalRows ?? [] });
        }
        if (sql.includes('SELECT slug FROM rbac_modules')) {
          return Promise.resolve({ rows: [] });
        }
        return Promise.resolve({ rows: [] });
      });
    }

    const allFalse = (slug: string) => ({
      module_slug: slug,
      can_read: false,
      can_write: false,
      can_create: false,
      can_update: false,
      can_delete: false,
      can_manage: false,
    });

    it('shows only enabled default modules for a doctor whose RBAC rows are all unchecked', async () => {
      mockAccessQueries({
        role: { name: 'DOCTOR_ONLY_DEFAULTS', is_system_role: false },
        rbacRows: ['APPOINTMENTS', 'PRESCRIPTIONS', 'PHARMACY'].map(allFalse),
        portalRows: [
          { module_slug: 'APPOINTMENTS', is_mandatory: false, is_enabled: true },
          { module_slug: 'AVAILABILITY', is_mandatory: true, is_enabled: true },
          { module_slug: 'PRESCRIPTIONS', is_mandatory: false, is_enabled: false },
          // Enabled in the DB but not a Doctor-configurable module: must be ignored
          { module_slug: 'HOSPITALS', is_mandatory: false, is_enabled: true },
        ],
      });

      const access = await rbacService.getEffectiveAccess('DOCTOR_ONLY_DEFAULTS');
      const visible = access.permissions.filter((p) => p.can_read).map((p) => p.module_slug).sort();

      expect(access.portalType).toBe('DOCTOR');
      expect(access.fullAccess).toBe(false);
      expect(visible).toEqual(['APPOINTMENTS', 'AVAILABILITY']);
      // Default module with no RBAC grant falls back to the built-in doctor action template
      const appts = access.permissions.find((p) => p.module_slug === 'APPOINTMENTS');
      expect(appts).toMatchObject({ can_read: true, can_create: true, can_update: true });
    });

    it('RBAC grants add modules and control actions on top of the defaults', async () => {
      mockAccessQueries({
        role: { name: 'DOCTOR_WITH_RBAC', is_system_role: false },
        rbacRows: [
          // Extra module beyond the defaults, read + create only
          { ...allFalse('PHARMACY'), can_read: true, can_create: true },
          // Restricts actions on an enabled default module to read-only
          { ...allFalse('APPOINTMENTS'), can_read: true },
        ],
        portalRows: [{ module_slug: 'APPOINTMENTS', is_mandatory: false, is_enabled: true }],
      });

      await expect(rbacService.hasPermission('DOCTOR_WITH_RBAC', 'PHARMACY', 'read')).resolves.toBe(true);
      await expect(rbacService.hasPermission('DOCTOR_WITH_RBAC', 'PHARMACY', 'create')).resolves.toBe(true);
      await expect(rbacService.hasPermission('DOCTOR_WITH_RBAC', 'PHARMACY', 'delete')).resolves.toBe(false);
      await expect(rbacService.hasPermission('DOCTOR_WITH_RBAC', 'APPOINTMENTS', 'read')).resolves.toBe(true);
      await expect(rbacService.hasPermission('DOCTOR_WITH_RBAC', 'APPOINTMENTS', 'update')).resolves.toBe(false);
      await expect(rbacService.hasPermission('DOCTOR_WITH_RBAC', 'HOSPITALS', 'read')).resolves.toBe(false);
    });

    it('resolves a patient login to the patient RBAC role and Patient default modules', async () => {
      mockAccessQueries({
        role: null,
        allRoles: [
          { name: 'ADMIN', is_system_role: false },
          { name: 'Patients', is_system_role: false },
        ],
        portalRows: [
          { module_slug: 'DASHBOARD', is_mandatory: true, is_enabled: true },
          { module_slug: 'MEDICAL_RECORDS', is_mandatory: false, is_enabled: false },
        ],
      });

      const access = await rbacService.getEffectiveAccess('patient_login_alias');
      expect(access.portalType).toBe('PATIENT');
      expect(access.permissions.map((p) => p.module_slug)).toEqual(['DASHBOARD']);
    });

    it('gives super admin full access regardless of default modules', async () => {
      mockAccessQueries({ role: { name: 'Super admin', is_system_role: false } });
      const access = await rbacService.getEffectiveAccess('Super admin');
      expect(access.fullAccess).toBe(true);
      await expect(rbacService.hasPermission('Super admin', 'ROLES', 'delete')).resolves.toBe(true);
    });
  });

  it('requirePermission rejects write/delete requests with ForbiddenError when role only has read permission', async () => {
    vi.spyOn(rbacService, 'hasPermission')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false);

    const makeReq = () =>
      ({
        headers: {},
        query: {},
        user: {
          id: 'doc-user-1',
          email: 'doctor@clinic.com',
          role: 'DOCTOR',
          rbacRole: 'Doctor',
        },
      }) as unknown as Request;

    const res = {} as Response;

    const nextRead = vi.fn() as unknown as NextFunction;
    await requirePermission('AVAILABILITY', 'read')(makeReq(), res, nextRead);
    await vi.waitFor(() => {
      expect(nextRead).toHaveBeenCalledWith();
    });

    const nextWrite = vi.fn() as unknown as NextFunction;
    await requirePermission('AVAILABILITY', 'write')(makeReq(), res, nextWrite);
    await vi.waitFor(() => {
      expect(nextWrite).toHaveBeenCalledWith(expect.any(ForbiddenError));
    });

    const nextDelete = vi.fn() as unknown as NextFunction;
    await requirePermission('AVAILABILITY', 'delete')(makeReq(), res, nextDelete);
    await vi.waitFor(() => {
      expect(nextDelete).toHaveBeenCalledWith(expect.any(ForbiddenError));
    });
  });

  // BUG-0134 / BUG-0135: the Roles screen sends can_write = create || update, so a
  // Create + Read + Delete grant arrives with can_write: true. That must not imply Update.
  const createReadDelete = (module_slug: string) => ({
    module_slug,
    can_read: true,
    can_write: true,
    can_create: true,
    can_update: false,
    can_delete: true,
    can_manage: false,
  });

  it.each(['LABS', 'LINKED_MEDICALS'])(
    'persists a Create + Read + Delete grant on %s without Update or Manage',
    async (slug) => {
      const executedQueries: { sql: string; params: unknown[] | undefined }[] = [];
      mockQuery.mockImplementation((sql: string, params?: unknown[]) => {
        executedQueries.push({ sql, params });
        if (sql.includes('SELECT name, is_system_role FROM rbac_roles')) {
          return Promise.resolve({ rows: [{ name: 'Lab Staff', is_system_role: false }] });
        }
        return Promise.resolve({ rows: [] });
      });
      // updateRole re-reads the role at the end; only the persisted row matters here.
      vi.spyOn(rbacService, 'getRoleByName').mockResolvedValue({
        name: 'Lab Staff',
        description: 'Network staff',
        is_system_role: false,
        permissions: [],
      });

      await rbacService.updateRole('Lab Staff', {
        name: 'Lab Staff',
        description: 'Network staff',
        permissions: [createReadDelete(slug)],
      });

      const insert = executedQueries.find((q) => q.sql.includes('INSERT INTO rbac_role_permissions'));
      // role, slug, read, write, delete, create, update, manage
      expect(insert?.params).toEqual(['Lab Staff', slug, true, true, true, true, false, false]);
    },
  );

  it.each(['LABS', 'LINKED_MEDICALS'])(
    'hasPermission denies update on %s for a Create + Read + Delete role',
    async (slug) => {
      vi.spyOn(rbacService, 'getRoleByName').mockResolvedValue({
        name: 'Lab Staff',
        description: 'Network staff',
        is_system_role: false,
        permissions: [createReadDelete(slug)],
      });

      await expect(rbacService.hasPermission('Lab Staff', slug, 'read')).resolves.toBe(true);
      await expect(rbacService.hasPermission('Lab Staff', slug, 'create')).resolves.toBe(true);
      await expect(rbacService.hasPermission('Lab Staff', slug, 'delete')).resolves.toBe(true);
      await expect(rbacService.hasPermission('Lab Staff', slug, 'update')).resolves.toBe(false);
      await expect(rbacService.hasPermission('Lab Staff', slug, 'manage')).resolves.toBe(false);
    },
  );

  it.each(['LABS', 'LINKED_MEDICALS'])(
    'hasPermission allows update on %s when Edit is explicitly granted',
    async (slug) => {
      vi.spyOn(rbacService, 'getRoleByName').mockResolvedValue({
        name: 'Lab Editor',
        description: 'Network editor',
        is_system_role: false,
        permissions: [
          {
            module_slug: slug,
            can_read: true,
            can_write: true,
            can_create: false,
            can_update: true,
            can_delete: false,
            can_manage: false,
          },
        ],
      });

      await expect(rbacService.hasPermission('Lab Editor', slug, 'update')).resolves.toBe(true);
      await expect(rbacService.hasPermission('Lab Editor', slug, 'create')).resolves.toBe(false);
    },
  );

  it('getRoleByName reports can_update false for a saved Create + Read + Delete row', async () => {
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM rbac_roles')) {
        return Promise.resolve({
          rows: [{ name: 'Lab Staff', description: 'Network staff', is_system_role: false }],
        });
      }
      if (sql.includes('FROM rbac_role_permissions')) {
        return Promise.resolve({ rows: [createReadDelete('LABS'), createReadDelete('LINKED_MEDICALS')] });
      }
      return Promise.resolve({ rows: [] });
    });

    const role = await rbacService.getRoleByName('Lab Staff');
    for (const slug of ['LABS', 'LINKED_MEDICALS']) {
      const perm = (role.permissions as { module_slug: string }[]).find(
        (p) => p.module_slug === slug,
      );
      expect(perm).toMatchObject({ can_create: true, can_update: false, can_manage: false });
    }
  });

  it('still treats a legacy can_write-only row (no granular flags) as create + update', async () => {
    vi.spyOn(rbacService, 'getRoleByName').mockResolvedValue({
      name: 'Legacy',
      description: 'Pre-granular role',
      is_system_role: false,
      permissions: [
        { module_slug: 'LABS', can_read: true, can_write: true, can_create: false, can_update: false, can_delete: false },
      ],
    });

    await expect(rbacService.hasPermission('Legacy', 'LABS', 'create')).resolves.toBe(true);
    await expect(rbacService.hasPermission('Legacy', 'LABS', 'update')).resolves.toBe(true);
  });

  it('requirePermission rejects update requests for a Create + Read + Delete role', async () => {
    vi.spyOn(rbacService, 'getRoleByName').mockResolvedValue({
      name: 'Lab Staff',
      description: 'Network staff',
      is_system_role: false,
      permissions: [createReadDelete('LABS'), createReadDelete('LINKED_MEDICALS')],
    });
    const req = {
      headers: {},
      query: {},
      user: { id: 'staff-1', email: 'staff@clinic.com', role: 'staff', rbacRole: 'Lab Staff' },
    } as unknown as Request;

    for (const slug of ['LABS', 'LINKED_MEDICALS']) {
      const next = vi.fn() as unknown as NextFunction;
      await requirePermission(slug, 'update')(req, {} as Response, next);
      await vi.waitFor(() => {
        expect(next).toHaveBeenCalledWith(expect.any(ForbiddenError));
      });
    }
  });
});
