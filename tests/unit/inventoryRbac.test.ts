import type { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockQuery } = vi.hoisted(() => ({ mockQuery: vi.fn() }));

vi.mock('@/db/pool.js', () => ({
  pool: { query: mockQuery, connect: vi.fn() },
}));

import { ConflictError, ForbiddenError } from '@/http/errors.js';
import { requireAnyPermission, requirePermission } from '@/http/middleware/rbac.middleware.js';
import * as strengthService from '@/modules/medicine_strengths/medicine_strengths.service.js';
import { invalidateEffectiveAccessCache, type PermissionInput, rbacService } from '@/modules/rbac/rbac.service.js';

type Grant = Partial<Omit<PermissionInput, 'module_slug'>>;

function withPermissions(perms: Record<string, Grant>) {
  vi.spyOn(rbacService, 'getEffectiveAccess').mockResolvedValue({
    roleName: 'Storekeeper',
    portalType: null,
    fullAccess: false,
    modules: [],
    knownModules: [],
    disabledModules: [],
    permissions: Object.entries(perms).map(([module_slug, g]) => ({
      module_slug,
      can_read: false,
      can_write: false,
      can_create: false,
      can_update: false,
      can_delete: false,
      can_manage: false,
      ...g,
    })),
  });
}

const req = () =>
  ({
    headers: {},
    query: {},
    user: { id: 'u-1', email: 'store@clinic.test', role: 'staff', rbacRole: 'Storekeeper' },
  }) as unknown as Request;

async function run(mw: ReturnType<typeof requirePermission>): Promise<unknown> {
  const next = vi.fn();
  mw(req(), {} as Response, next as unknown as NextFunction);
  await vi.waitFor(() => expect(next).toHaveBeenCalled());
  return next.mock.calls[0]?.[0];
}

describe('Medicine Inventory RBAC', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockQuery.mockReset();
    invalidateEffectiveAccessCache();
  });

  it('each INVENTORY action needs its own grant; Manage grants all', async () => {
    const actions = ['read', 'create', 'update', 'delete'] as const;
    const grantFor = { read: 'can_read', create: 'can_create', update: 'can_update', delete: 'can_delete' } as const;

    for (const granted of actions) {
      withPermissions({ INVENTORY: { can_read: true, [grantFor[granted]]: true } });
      for (const action of actions) {
        const expected = action === 'read' || action === granted;
        await expect(rbacService.hasPermission('Storekeeper', 'INVENTORY', action)).resolves.toBe(expected);
      }
      vi.restoreAllMocks();
    }

    withPermissions({ INVENTORY: { can_manage: true } });
    for (const action of [...actions, 'manage'] as const) {
      await expect(rbacService.hasPermission('Storekeeper', 'INVENTORY', action)).resolves.toBe(true);
    }
  });

  it('a configured INVENTORY row is not widened by a PHARMACY grant on shared variant routes', async () => {
    withPermissions({ INVENTORY: { can_read: true }, PHARMACY: { can_manage: true } });
    expect(await run(requirePermission('INVENTORY', 'delete', ['PHARMACY']))).toBeInstanceOf(ForbiddenError);
    expect(await run(requirePermission('INVENTORY', 'read', ['PHARMACY']))).toBeUndefined();
  });

  it('the medicine Excel import accepts INVENTORY create or PHARMACY create, nothing less', async () => {
    const importGuard = requireAnyPermission([
      ['PHARMACY', 'create'],
      ['INVENTORY', 'create'],
    ]);

    // A read-only PHARMACY row must not block an INVENTORY create grant.
    withPermissions({ INVENTORY: { can_read: true, can_create: true }, PHARMACY: { can_read: true } });
    expect(await run(importGuard)).toBeUndefined();
    vi.restoreAllMocks();

    withPermissions({ PHARMACY: { can_read: true, can_create: true } });
    expect(await run(importGuard)).toBeUndefined();
    vi.restoreAllMocks();

    withPermissions({ INVENTORY: { can_read: true, can_update: true, can_delete: true }, PHARMACY: { can_read: true } });
    expect(await run(importGuard)).toBeInstanceOf(ForbiddenError);
  });

  it('deleting a variant that has stock history is a 409, not a 500', async () => {
    mockQuery.mockImplementation((sql: string) => {
      if (/^\s*DELETE/i.test(sql)) {
        return Promise.reject(Object.assign(new Error('fk'), { code: '23503' }));
      }
      return Promise.resolve({ rows: [{ id: 'v-1' }], rowCount: 1 });
    });
    await expect(strengthService.deleteVariant('v-1')).rejects.toBeInstanceOf(ConflictError);
  });
});
