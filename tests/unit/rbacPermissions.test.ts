import type {NextFunction, Request, Response} from 'express';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const {mockQuery, mockRelease, mockConnect} = vi.hoisted(() => ({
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

import {ForbiddenError} from '@/http/errors.js';
import {
  requirePermission,
  requirePermissionOrPatient,
} from '@/http/middleware/rbac.middleware.js';
import {
  invalidateEffectiveAccessCache,
  rbacService,
} from '@/modules/rbac/rbac.service.js';

describe('RBAC Service & Middleware Permission Enforcement', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockQuery.mockReset();
    mockRelease.mockReset();
    mockConnect.mockReset();
    invalidateEffectiveAccessCache();
    mockConnect.mockResolvedValue({
      query: mockQuery,
      release: mockRelease,
    });
  });

  it('returns exact saved DB permissions for persisted DOCTOR role without overriding', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {name: 'DOCTOR', description: 'Clinician', is_system_role: false},
        ],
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
    const executedQueries: Array<{sql: string; params: unknown[] | undefined}> =
      [];

    mockQuery.mockImplementation((sql: string, params?: unknown[]) => {
      executedQueries.push({sql, params});
      if (sql.includes('SELECT name, is_system_role FROM rbac_roles')) {
        return Promise.resolve({
          rows: [{name: 'DOCTOR', is_system_role: false}],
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
      return Promise.resolve({rows: []});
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

    const insertCalls = executedQueries.filter(q =>
      q.sql.includes('INSERT INTO rbac_role_permissions'),
    );

    expect(insertCalls).toHaveLength(2);
    expect(insertCalls[0]?.params).toEqual([
      'DOCTOR',
      'AVAILABILITY',
      true,
      true,
      false,
      true,
      false,
      false,
    ]);
    expect(insertCalls[1]?.params).toEqual([
      'DOCTOR',
      'LABS',
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it('hasPermission strictly distinguishes create, read, update, delete, and manage flags', async () => {
    vi.spyOn(rbacService, 'getEffectiveAccess').mockResolvedValue({
      roleName: 'Doctor',
      portalType: 'DOCTOR',
      fullAccess: false,
      modules: [],
      knownModules: [],
      disabledModules: [],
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

    await expect(
      rbacService.hasPermission('Doctor', 'AVAILABILITY', 'read'),
    ).resolves.toBe(true);
    await expect(
      rbacService.hasPermission('Doctor', 'AVAILABILITY', 'create'),
    ).resolves.toBe(true);
    await expect(
      rbacService.hasPermission('Doctor', 'AVAILABILITY', 'update'),
    ).resolves.toBe(false);
    await expect(
      rbacService.hasPermission('Doctor', 'AVAILABILITY', 'delete'),
    ).resolves.toBe(false);
    await expect(
      rbacService.hasPermission('Doctor', 'AVAILABILITY', 'manage'),
    ).resolves.toBe(false);

    // can_manage grants full management across all 5 actions
    await expect(
      rbacService.hasPermission('Doctor', 'DOCTORS', 'create'),
    ).resolves.toBe(true);
    await expect(
      rbacService.hasPermission('Doctor', 'DOCTORS', 'read'),
    ).resolves.toBe(true);
    await expect(
      rbacService.hasPermission('Doctor', 'DOCTORS', 'update'),
    ).resolves.toBe(true);
    await expect(
      rbacService.hasPermission('Doctor', 'DOCTORS', 'delete'),
    ).resolves.toBe(true);
    await expect(
      rbacService.hasPermission('Doctor', 'DOCTORS', 'manage'),
    ).resolves.toBe(true);

    await expect(
      rbacService.hasPermission('Doctor', 'PHARMACY', 'read'),
    ).resolves.toBe(false);
  });

  it('explicit module permissions override alternateSlugs and doctor defaults', async () => {
    vi.spyOn(rbacService, 'getEffectiveAccess').mockResolvedValue({
      roleName: 'Doctor',
      portalType: 'DOCTOR',
      fullAccess: false,
      modules: [],
      knownModules: [],
      disabledModules: [],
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
      rbacService.hasPermission('Doctor', 'ALLIANCE_DOCTORS', 'read', [
        'DOCTORS',
        'HOSPITALS',
      ]),
    ).resolves.toBe(true);
    await expect(
      rbacService.hasPermission('Doctor', 'ALLIANCE_DOCTORS', 'create', [
        'DOCTORS',
        'HOSPITALS',
      ]),
    ).resolves.toBe(false);
    await expect(
      rbacService.hasPermission('Doctor', 'ALLIANCE_DOCTORS', 'update', [
        'DOCTORS',
        'HOSPITALS',
      ]),
    ).resolves.toBe(false);
    await expect(
      rbacService.hasPermission('Doctor', 'ALLIANCE_DOCTORS', 'delete', [
        'DOCTORS',
        'HOSPITALS',
      ]),
    ).resolves.toBe(false);
    await expect(
      rbacService.hasPermission('Doctor', 'ALLIANCE_DOCTORS', 'manage', [
        'DOCTORS',
        'HOSPITALS',
      ]),
    ).resolves.toBe(false);

    // Explicit read-only on clinical module overrides doctor clinical fallback
    await expect(
      rbacService.hasPermission('Doctor', 'PRESCRIPTIONS', 'read'),
    ).resolves.toBe(true);
    await expect(
      rbacService.hasPermission('Doctor', 'PRESCRIPTIONS', 'create'),
    ).resolves.toBe(false);
  });

  describe('Default Package + RBAC permissions', () => {
    type ConfigRow = {
      module_slug: string;
      is_mandatory: boolean;
      is_enabled: boolean;
    };
    /** Mocks the reads getEffectiveAccess performs (role, RBAC rows, portal config). */
    function mockAccessQueries(opts: {
      role: {name: string; is_system_role: boolean} | null;
      allRoles?: Array<{name: string; is_system_role: boolean}>;
      rbacRows?: Array<Record<string, unknown>>;
      /** The role's own Default Package rows. */
      portalRows?: ConfigRow[];
    }) {
      mockQuery.mockImplementation((sql: string, params?: unknown[]) => {
        if (sql.includes('FROM rbac_roles WHERE LOWER(name)')) {
          return Promise.resolve({rows: opts.role ? [opts.role] : []});
        }
        if (sql.includes('FROM rbac_roles ORDER BY')) {
          return Promise.resolve({rows: opts.allRoles ?? []});
        }
        if (sql.includes('FROM rbac_role_permissions WHERE LOWER(role_name)')) {
          return Promise.resolve({rows: opts.rbacRows ?? []});
        }
        if (
          sql.includes('FROM portal_module_configs') &&
          sql.includes('WHERE portal_type = $1')
        ) {
          const portal = String(params?.[0]);
          return Promise.resolve({
            rows: (opts.portalRows ?? []).map(r => ({
              ...r,
              portal_type: portal,
            })),
          });
        }
        return Promise.resolve({rows: []});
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
    const readOnly = (slug: string) => ({...allFalse(slug), can_read: true});
    const visibleOf = async (role: string) =>
      (await rbacService.getEffectiveAccess(role)).permissions
        .filter(p => p.can_read)
        .map(p => p.module_slug)
        .sort();

    it('Default Package modules that are on are visible without a grant; off and ungranted stays hidden', async () => {
      mockAccessQueries({
        role: {name: 'DOCTOR_ONLY_DEFAULTS', is_system_role: false},
        // No row at all for APPOINTMENTS or AVAILABILITY in the role's matrix.
        rbacRows: ['PRESCRIPTIONS', 'PHARMACY'].map(allFalse),
        portalRows: [
          // On in the package, no row: visible with the package's default access
          {module_slug: 'APPOINTMENTS', is_mandatory: false, is_enabled: true},
          // Mandatory: shown with the built-in doctor template
          {module_slug: 'AVAILABILITY', is_mandatory: true, is_enabled: true},
          // Off in the package and not granted: hidden
          {
            module_slug: 'PRESCRIPTIONS',
            is_mandatory: false,
            is_enabled: false,
          },
          // Enabled in the DB but not a Doctor-configurable module: must be ignored
          {module_slug: 'HOSPITALS', is_mandatory: false, is_enabled: true},
        ],
      });

      const access = await rbacService.getEffectiveAccess(
        'DOCTOR_ONLY_DEFAULTS',
      );
      const visible = access.permissions
        .filter(p => p.can_read)
        .map(p => p.module_slug)
        .sort();

      expect(access.portalType).toBe('DOCTOR');
      expect(access.fullAccess).toBe(false);
      expect(visible).toEqual(['APPOINTMENTS', 'AVAILABILITY']);
      expect(
        access.permissions.find(p => p.module_slug === 'AVAILABILITY'),
      ).toMatchObject({can_read: true});
      expect(access.disabledModules).toContain('PRESCRIPTIONS');
      expect(access.disabledModules).not.toContain('APPOINTMENTS');
      await expect(
        rbacService.hasPermission(
          'DOCTOR_ONLY_DEFAULTS',
          'PRESCRIPTIONS',
          'read',
        ),
      ).resolves.toBe(false);
    });

    it('All Modules adds to the Default Package: a granted module shows even when the package has it off', async () => {
      mockAccessQueries({
        role: {name: 'ADMIN', is_system_role: false},
        rbacRows: [
          readOnly('APPOINTMENTS'),
          {
            ...allFalse('ROLES'),
            can_read: true,
            can_create: true,
            can_update: true,
            can_delete: true,
            can_manage: true,
          },
          allFalse('HOSPITALS'),
        ],
        portalRows: [
          {module_slug: 'APPOINTMENTS', is_mandatory: false, is_enabled: false},
          {module_slug: 'ROLES', is_mandatory: false, is_enabled: false},
          {module_slug: 'HOSPITALS', is_mandatory: false, is_enabled: false},
          {module_slug: 'DASHBOARD', is_mandatory: true, is_enabled: true},
        ],
      });
      // Combined set, each module once.
      const access = await rbacService.getEffectiveAccess('ADMIN');
      const slugs = access.permissions.map(p => p.module_slug);
      expect(new Set(slugs).size).toBe(slugs.length);
      expect(await visibleOf('ADMIN')).toEqual([
        'APPOINTMENTS',
        'DASHBOARD',
        'ROLES',
      ]);
      // Each module keeps exactly its granted actions.
      await expect(
        rbacService.hasPermission('ADMIN', 'APPOINTMENTS', 'read'),
      ).resolves.toBe(true);
      await expect(
        rbacService.hasPermission('ADMIN', 'APPOINTMENTS', 'update'),
      ).resolves.toBe(false);
      await expect(
        rbacService.hasPermission('ADMIN', 'ROLES', 'delete'),
      ).resolves.toBe(true);
      // Neither on in the package nor granted: hidden and denied.
      await expect(
        rbacService.hasPermission('ADMIN', 'HOSPITALS', 'read'),
      ).resolves.toBe(false);
      expect(access.disabledModules).toContain('HOSPITALS');
      for (const shown of ['APPOINTMENTS', 'ROLES', 'DASHBOARD']) {
        expect(access.disabledModules).not.toContain(shown);
      }
    });

    it('RBAC grants control actions; modules outside the portal package stay RBAC-only', async () => {
      mockAccessQueries({
        role: {name: 'DOCTOR_WITH_RBAC', is_system_role: false},
        rbacRows: [
          // Module the Doctor package cannot configure, read + create only
          {...allFalse('PHARMACY'), can_read: true, can_create: true},
          // Restricts actions on an enabled package module to read-only
          readOnly('APPOINTMENTS'),
        ],
        portalRows: [
          {module_slug: 'APPOINTMENTS', is_mandatory: false, is_enabled: true},
        ],
      });

      await expect(
        rbacService.hasPermission('DOCTOR_WITH_RBAC', 'PHARMACY', 'read'),
      ).resolves.toBe(true);
      await expect(
        rbacService.hasPermission('DOCTOR_WITH_RBAC', 'PHARMACY', 'create'),
      ).resolves.toBe(true);
      await expect(
        rbacService.hasPermission('DOCTOR_WITH_RBAC', 'PHARMACY', 'delete'),
      ).resolves.toBe(false);
      await expect(
        rbacService.hasPermission('DOCTOR_WITH_RBAC', 'APPOINTMENTS', 'read'),
      ).resolves.toBe(true);
      await expect(
        rbacService.hasPermission('DOCTOR_WITH_RBAC', 'APPOINTMENTS', 'update'),
      ).resolves.toBe(false);
      await expect(
        rbacService.hasPermission('DOCTOR_WITH_RBAC', 'HOSPITALS', 'read'),
      ).resolves.toBe(false);
    });

    it('resolves a patient login to the patient RBAC role and Patient default modules', async () => {
      mockAccessQueries({
        role: null,
        allRoles: [
          {name: 'ADMIN', is_system_role: false},
          {name: 'Patients', is_system_role: false},
        ],
        portalRows: [
          {module_slug: 'DASHBOARD', is_mandatory: true, is_enabled: true},
          {
            module_slug: 'MEDICAL_RECORDS',
            is_mandatory: false,
            is_enabled: false,
          },
        ],
      });

      const access = await rbacService.getEffectiveAccess(
        'patient_login_alias',
      );
      expect(access.portalType).toBe('PATIENT');
      // The package's modules, plus the patient's own chat (self-service baseline).
      expect(access.permissions.map(p => p.module_slug)).toEqual([
        'DASHBOARD',
        'CHAT',
      ]);
    });

    // Medical Records on in the Patient package, off in the Doctor and Admin
    // packages. A role that grants it in All Modules sees it anyway.
    describe('Medical Records on for Patient only', () => {
      const pkg = (on: boolean) => [
        {module_slug: 'MEDICAL_RECORDS', is_mandatory: false, is_enabled: on},
      ];

      it('Patient sees it and can read it', async () => {
        mockAccessQueries({
          role: {name: 'PATIENT', is_system_role: false},
          rbacRows: [readOnly('MEDICAL_RECORDS')],
          portalRows: pkg(true),
        });
        expect(await visibleOf('PATIENT')).toEqual(['CHAT', 'MEDICAL_RECORDS']);
        await expect(
          rbacService.hasPermission('PATIENT', 'MEDICAL_RECORDS', 'read'),
        ).resolves.toBe(true);
      });

      it('Doctor sees it through its All Modules grant, read only', async () => {
        mockAccessQueries({
          role: {name: 'DOCTOR', is_system_role: false},
          rbacRows: [readOnly('MEDICAL_RECORDS')],
          portalRows: pkg(false),
        });
        expect(await visibleOf('DOCTOR')).toEqual(['MEDICAL_RECORDS']);
        await expect(
          rbacService.hasPermission('DOCTOR', 'MEDICAL_RECORDS', 'read'),
        ).resolves.toBe(true);
        await expect(
          rbacService.hasPermission('DOCTOR', 'MEDICAL_RECORDS', 'update'),
        ).resolves.toBe(false);
      });

      it('Doctor without a grant does not see it, and the doctor read fallback does not reopen it', async () => {
        mockAccessQueries({
          role: {name: 'DOCTOR', is_system_role: false},
          rbacRows: [allFalse('MEDICAL_RECORDS')],
          portalRows: pkg(false),
        });
        expect(await visibleOf('DOCTOR')).toEqual([]);
        await expect(
          rbacService.hasPermission('DOCTOR', 'MEDICAL_RECORDS', 'read'),
        ).resolves.toBe(false);
      });

      it('Admin without a grant does not see it', async () => {
        mockAccessQueries({
          role: {name: 'ADMIN', is_system_role: false},
          rbacRows: [],
          portalRows: pkg(false),
        });
        expect(await visibleOf('ADMIN')).toEqual([]);
        await expect(
          rbacService.hasPermission('ADMIN', 'MEDICAL_RECORDS', 'read'),
        ).resolves.toBe(false);
      });

      it('Common Modules no longer exists: nothing outside the package can hide a granted module', async () => {
        mockAccessQueries({
          role: {name: 'PATIENT', is_system_role: false},
          rbacRows: [readOnly('MEDICAL_RECORDS'), readOnly('CHAT')],
          portalRows: [
            {
              module_slug: 'MEDICAL_RECORDS',
              is_mandatory: true,
              is_enabled: true,
            },
          ],
        });
        expect(await visibleOf('PATIENT')).toEqual(['CHAT', 'MEDICAL_RECORDS']);
        await expect(
          rbacService.hasPermission('PATIENT', 'CHAT', 'read'),
        ).resolves.toBe(true);
        const configSql = mockQuery.mock.calls
          .map(c => String(c[0]))
          .filter(q => q.includes('FROM portal_module_configs'));
        expect(configSql.some(q => q.includes('COMMON'))).toBe(false);
      });
    });

    it('doctor access strictly follows explicit grants and enabled Doctor Default Package without hardcoded fallbacks', async () => {
      mockAccessQueries({
        role: {name: 'DOCTOR', is_system_role: false},
        portalRows: [
          {module_slug: 'PATIENTS', is_mandatory: false, is_enabled: true},
        ],
      });
      await expect(
        rbacService.hasPermission('DOCTOR', 'PATIENTS', 'read'),
      ).resolves.toBe(true);
      await expect(
        rbacService.hasPermission('DOCTOR', 'DOCTORS', 'read'),
      ).resolves.toBe(false);
      await expect(
        rbacService.hasPermission('DOCTOR', 'CHAT', 'read'),
      ).resolves.toBe(false);
    });

    it('Create, Update or Delete without Read still shows the module; other actions stay off', async () => {
      mockAccessQueries({
        role: {name: 'Hospital Desk', is_system_role: false},
        rbacRows: [
          {...allFalse('HOSPITALS'), can_create: true, can_delete: true},
        ],
      });
      expect(await visibleOf('Hospital Desk')).toEqual(['HOSPITALS']);
      await expect(
        rbacService.hasPermission('Hospital Desk', 'HOSPITALS', 'read'),
      ).resolves.toBe(true);
      await expect(
        rbacService.hasPermission('Hospital Desk', 'HOSPITALS', 'create'),
      ).resolves.toBe(true);
      await expect(
        rbacService.hasPermission('Hospital Desk', 'HOSPITALS', 'delete'),
      ).resolves.toBe(true);
      await expect(
        rbacService.hasPermission('Hospital Desk', 'HOSPITALS', 'update'),
      ).resolves.toBe(false);
      await expect(
        rbacService.hasPermission('Hospital Desk', 'HOSPITALS', 'manage'),
      ).resolves.toBe(false);
    });

    it('gives super admin full access regardless of default modules', async () => {
      mockAccessQueries({role: {name: 'Super admin', is_system_role: false}});
      const access = await rbacService.getEffectiveAccess('Super admin');
      expect(access.fullAccess).toBe(true);
      await expect(
        rbacService.hasPermission('Super admin', 'ROLES', 'delete'),
      ).resolves.toBe(true);
    });

    it('returns all 17 explicitly assigned Patient modules alongside Default Package defaults', async () => {
      const assigned17 = [
        'DASHBOARD',
        'DOCTORS',
        'AVAILABILITY',
        'APPOINTMENTS',
        'MEDICAL_RECORDS',
        'PRESCRIPTIONS',
        'HOSPITALS',
        'BRANCHES',
        'LABS',
        'PHARMACY',
        'INVENTORY',
        'ORDERS',
        'USERS',
        'STAFF',
        'ROLES',
        'PATIENT_SUPPORT',
        'CHAT',
      ];
      mockAccessQueries({
        role: {name: 'Patient', is_system_role: false},
        rbacRows: assigned17.map(slug => readOnly(slug)),
        portalRows: [
          {module_slug: 'DASHBOARD', is_mandatory: true, is_enabled: true},
          {module_slug: 'DOCTORS', is_mandatory: true, is_enabled: true},
          {module_slug: 'AVAILABILITY', is_mandatory: true, is_enabled: true},
          {module_slug: 'APPOINTMENTS', is_mandatory: true, is_enabled: true},
          {module_slug: 'PRESCRIPTIONS', is_mandatory: true, is_enabled: true},
          {
            module_slug: 'MEDICAL_RECORDS',
            is_mandatory: true,
            is_enabled: true,
          },
        ],
      });

      const access = await rbacService.getEffectiveAccess('Patient');
      expect(access.explicitModules).toEqual([...assigned17].sort());
      expect(access.permissions.map(p => p.module_slug).sort()).toEqual(
        [...assigned17].sort(),
      );
      await expect(
        rbacService.hasPermission('Patient', 'USERS', 'read'),
      ).resolves.toBe(true);
      await expect(
        rbacService.hasPermission('Patient', 'CLIENT_PORTALS', 'read'),
      ).resolves.toBe(false);
    });

    it('denies SETTINGS and other unassigned modules even when PATIENT_SUPPORT or USERS are granted', async () => {
      mockAccessQueries({
        role: {name: 'Patient', is_system_role: false},
        rbacRows: [
          readOnly('PATIENT_SUPPORT'),
          readOnly('USERS'),
          readOnly('PATIENTS'),
        ],
      });
      await expect(
        rbacService.hasPermission('Patient', 'PATIENT_SUPPORT', 'read'),
      ).resolves.toBe(true);
      await expect(
        rbacService.hasPermission('Patient', 'USERS', 'read'),
      ).resolves.toBe(true);
      await expect(
        rbacService.hasPermission('Patient', 'SETTINGS', 'read'),
      ).resolves.toBe(false);
      await expect(
        rbacService.hasPermission('Patient', 'ATTENDANCE', 'read'),
      ).resolves.toBe(false);
      await expect(
        rbacService.hasPermission('Patient', 'PATIENT_TIMELINES', 'read'),
      ).resolves.toBe(false);
    });

    const patientReq = (rbacRole: string) =>
      ({
        headers: {},
        query: {},
        user: {
          id: 'p-1',
          email: 'patient@clinic.test',
          role: 'patient',
          rbacRole,
        },
      }) as unknown as Request;

    it('keeps an explicit all-off row as a denial: the Default Package never reopens it', async () => {
      mockAccessQueries({
        role: {name: 'DOCTOR_DENIED', is_system_role: false},
        rbacRows: [allFalse('APPOINTMENTS'), allFalse('PRESCRIPTIONS')],
        portalRows: [
          {module_slug: 'APPOINTMENTS', is_mandatory: false, is_enabled: true},
          {module_slug: 'PRESCRIPTIONS', is_mandatory: true, is_enabled: true},
        ],
      });

      // On in the package but switched off in the matrix: hidden, no action at all.
      for (const action of [
        'read',
        'create',
        'update',
        'delete',
        'manage',
      ] as const) {
        await expect(
          rbacService.hasPermission('DOCTOR_DENIED', 'APPOINTMENTS', action),
        ).resolves.toBe(false);
      }
      const access = await rbacService.getEffectiveAccess('DOCTOR_DENIED');
      expect(access.disabledModules).toContain('APPOINTMENTS');

      // Mandatory in the package: the denial holds there too, not even read.
      for (const action of [
        'read',
        'create',
        'update',
        'delete',
        'manage',
      ] as const) {
        await expect(
          rbacService.hasPermission('DOCTOR_DENIED', 'PRESCRIPTIONS', action),
        ).resolves.toBe(false);
      }
      expect(access.disabledModules).toContain('PRESCRIPTIONS');
      expect(access.permissions.map(p => p.module_slug)).not.toContain(
        'PRESCRIPTIONS',
      );
      expect(access.permissions.map(p => p.module_slug)).not.toContain(
        'APPOINTMENTS',
      );
    });

    it('an absent row is not a denial: package modules then get their default access', async () => {
      mockAccessQueries({
        role: {name: 'DOCTOR_DEFAULTS', is_system_role: false},
        rbacRows: [],
        portalRows: [
          {module_slug: 'APPOINTMENTS', is_mandatory: false, is_enabled: true},
          {module_slug: 'PRESCRIPTIONS', is_mandatory: true, is_enabled: true},
        ],
      });
      for (const slug of ['APPOINTMENTS', 'PRESCRIPTIONS']) {
        await expect(
          rbacService.hasPermission('DOCTOR_DEFAULTS', slug, 'read'),
        ).resolves.toBe(true);
      }
      const access = await rbacService.getEffectiveAccess('DOCTOR_DEFAULTS');
      expect(access.disabledModules).not.toContain('PRESCRIPTIONS');
      expect(access.disabledModules).not.toContain('APPOINTMENTS');
    });

    it('an explicit all-off row on a mandatory module also denies Admin roles, which default to full access', async () => {
      mockAccessQueries({
        role: {name: 'ADMIN', is_system_role: false},
        rbacRows: [allFalse('SETTINGS')],
        portalRows: [
          {module_slug: 'SETTINGS', is_mandatory: true, is_enabled: true},
          {module_slug: 'USERS', is_mandatory: true, is_enabled: true},
        ],
      });
      for (const action of [
        'read',
        'create',
        'update',
        'delete',
        'manage',
      ] as const) {
        await expect(
          rbacService.hasPermission('ADMIN', 'SETTINGS', action),
        ).resolves.toBe(false);
        // USERS has no row: the Admin template (full access) applies.
        await expect(
          rbacService.hasPermission('ADMIN', 'USERS', action),
        ).resolves.toBe(true);
      }
    });

    it('lets patients keep their own chat after the PATIENT role is removed, and nothing staff-wide', async () => {
      // As after migration 1803900000000: no patient role in Roles & Permissions.
      mockAccessQueries({
        role: null,
        allRoles: [{name: 'ADMIN', is_system_role: false}],
        portalRows: [
          {module_slug: 'APPOINTMENTS', is_mandatory: true, is_enabled: true},
        ],
      });

      // Chat routes use the patient guard; a staff guard refuses patient logins.
      for (const action of ['read', 'create', 'delete'] as const) {
        const next = vi.fn() as unknown as NextFunction;
        requirePermissionOrPatient('CHAT', action)(
          patientReq('patient'),
          {} as Response,
          next,
        );
        await vi.waitFor(() => expect(next).toHaveBeenCalledWith());
      }
      const staffNext = vi.fn() as unknown as NextFunction;
      requirePermission('CHAT', 'read')(
        patientReq('patient'),
        {} as Response,
        staffNext,
      );
      await vi.waitFor(() =>
        expect(staffNext).toHaveBeenCalledWith(expect.any(ForbiddenError)),
      );
      await expect(
        rbacService.hasPermission('patient', 'CHAT', 'manage'),
      ).resolves.toBe(false);
      // The staff support queue and other staff modules stay closed.
      await expect(
        rbacService.hasPermission('patient', 'PATIENT_SUPPORT', 'read'),
      ).resolves.toBe(false);
      await expect(
        rbacService.hasPermission('patient', 'PATIENTS', 'read'),
      ).resolves.toBe(false);
      await expect(
        rbacService.hasPermission('patient', 'USERS', 'read'),
      ).resolves.toBe(false);
    });

    it('an explicit all-off CHAT row for a patient role still turns chat off', async () => {
      mockAccessQueries({
        role: {name: 'Patient', is_system_role: false},
        rbacRows: [allFalse('CHAT')],
      });
      const next = vi.fn() as unknown as NextFunction;
      requirePermissionOrPatient('CHAT', 'read')(
        patientReq('Patient'),
        {} as Response,
        next,
      );
      await vi.waitFor(() => {
        expect(next).toHaveBeenCalledWith(expect.any(ForbiddenError));
      });
    });
  });

  describe('saving Default Packages', () => {
    function recordQueries() {
      const sqls: Array<{sql: string; params: unknown[] | undefined}> = [];
      mockQuery.mockImplementation((sql: string, params?: unknown[]) => {
        sqls.push({sql, params});
        return Promise.resolve({rows: []});
      });
      return sqls;
    }

    it('saves the package only, and writes nothing for Common Modules', async () => {
      const sqls = recordQueries();
      await rbacService.updatePortalModuleConfigs('PATIENT', [
        {module_slug: 'medical_records', is_enabled: true},
      ]);
      const upsert = sqls.find(
        q =>
          q.params?.[0] === 'PATIENT' &&
          q.sql.includes('VALUES ($1, $2, $3, $4'),
      );
      expect(upsert?.params).toEqual([
        'PATIENT',
        'MEDICAL_RECORDS',
        false,
        true,
      ]);
      expect(sqls.some(q => q.params?.includes('COMMON'))).toBe(false);
      expect(
        sqls.some(q =>
          (q.params?.[0] as unknown[] | undefined)?.includes?.('COMMON'),
        ),
      ).toBe(false);
      expect(sqls.some(q => q.sql === 'COMMIT')).toBe(true);
    });

    it('lists Default Packages only', async () => {
      mockQuery.mockImplementation((sql: string) => {
        if (sql.includes('SELECT slug, name, description FROM rbac_modules')) {
          return Promise.resolve({
            rows: [
              {
                slug: 'MEDICAL_RECORDS',
                name: 'Medical Records',
                description: '',
              },
            ],
          });
        }
        return Promise.resolve({rows: []});
      });
      const res = await rbacService.getPortalModuleConfigs();
      expect(Object.keys(res.portals).sort()).toEqual([
        'ADMIN',
        'DOCTOR',
        'PATIENT',
      ]);
      expect(Object.keys(res.configurable).sort()).toEqual([
        'ADMIN',
        'DOCTOR',
        'PATIENT',
      ]);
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
    await requirePermission('AVAILABILITY', 'delete')(
      makeReq(),
      res,
      nextDelete,
    );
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
    async slug => {
      const executedQueries: {sql: string; params: unknown[] | undefined}[] =
        [];
      mockQuery.mockImplementation((sql: string, params?: unknown[]) => {
        executedQueries.push({sql, params});
        if (sql.includes('SELECT name, is_system_role FROM rbac_roles')) {
          return Promise.resolve({
            rows: [{name: 'Lab Staff', is_system_role: false}],
          });
        }
        return Promise.resolve({rows: []});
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

      const insert = executedQueries.find(q =>
        q.sql.includes('INSERT INTO rbac_role_permissions'),
      );
      // role, slug, read, write, delete, create, update, manage
      expect(insert?.params).toEqual([
        'Lab Staff',
        slug,
        true,
        true,
        true,
        true,
        false,
        false,
      ]);
    },
  );

  /** The stored role and permission rows hasPermission reads via getEffectiveAccess. */
  function mockStoredRole(name: string, rows: Array<Record<string, unknown>>) {
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM rbac_roles WHERE LOWER(name)')) {
        return Promise.resolve({rows: [{name, is_system_role: false}]});
      }
      if (sql.includes('FROM rbac_role_permissions WHERE LOWER(role_name)')) {
        return Promise.resolve({rows});
      }
      return Promise.resolve({rows: []});
    });
  }

  it.each(['LABS', 'LINKED_MEDICALS'])(
    'hasPermission denies update on %s for a Create + Read + Delete role',
    async slug => {
      mockStoredRole('Lab Staff', [createReadDelete(slug)]);

      await expect(
        rbacService.hasPermission('Lab Staff', slug, 'read'),
      ).resolves.toBe(true);
      await expect(
        rbacService.hasPermission('Lab Staff', slug, 'create'),
      ).resolves.toBe(true);
      await expect(
        rbacService.hasPermission('Lab Staff', slug, 'delete'),
      ).resolves.toBe(true);
      await expect(
        rbacService.hasPermission('Lab Staff', slug, 'update'),
      ).resolves.toBe(false);
      await expect(
        rbacService.hasPermission('Lab Staff', slug, 'manage'),
      ).resolves.toBe(false);
    },
  );

  it.each(['LABS', 'LINKED_MEDICALS'])(
    'hasPermission allows update on %s when Edit is explicitly granted',
    async slug => {
      mockStoredRole('Lab Editor', [
        {
          module_slug: slug,
          can_read: true,
          can_write: true,
          can_create: false,
          can_update: true,
          can_delete: false,
          can_manage: false,
        },
      ]);

      await expect(
        rbacService.hasPermission('Lab Editor', slug, 'update'),
      ).resolves.toBe(true);
      await expect(
        rbacService.hasPermission('Lab Editor', slug, 'create'),
      ).resolves.toBe(false);
    },
  );

  it('getRoleByName reports can_update false for a saved Create + Read + Delete row', async () => {
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM rbac_roles')) {
        return Promise.resolve({
          rows: [
            {
              name: 'Lab Staff',
              description: 'Network staff',
              is_system_role: false,
            },
          ],
        });
      }
      if (sql.includes('FROM rbac_role_permissions')) {
        return Promise.resolve({
          rows: [createReadDelete('LABS'), createReadDelete('LINKED_MEDICALS')],
        });
      }
      return Promise.resolve({rows: []});
    });

    const role = await rbacService.getRoleByName('Lab Staff');
    for (const slug of ['LABS', 'LINKED_MEDICALS']) {
      const perm = (role.permissions as {module_slug: string}[]).find(
        p => p.module_slug === slug,
      );
      expect(perm).toMatchObject({
        can_create: true,
        can_update: false,
        can_manage: false,
      });
    }
  });

  it('still treats a legacy can_write-only row (no granular flags) as create + update', async () => {
    mockStoredRole('Legacy', [
      {
        module_slug: 'LABS',
        can_read: true,
        can_write: true,
        can_create: false,
        can_update: false,
        can_delete: false,
      },
    ]);

    await expect(
      rbacService.hasPermission('Legacy', 'LABS', 'create'),
    ).resolves.toBe(true);
    await expect(
      rbacService.hasPermission('Legacy', 'LABS', 'update'),
    ).resolves.toBe(true);
  });

  it('requirePermission rejects update requests for a Create + Read + Delete role', async () => {
    mockStoredRole('Lab Staff', [
      createReadDelete('LABS'),
      createReadDelete('LINKED_MEDICALS'),
    ]);
    const req = {
      headers: {},
      query: {},
      user: {
        id: 'staff-1',
        email: 'staff@clinic.com',
        role: 'staff',
        rbacRole: 'Lab Staff',
      },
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
