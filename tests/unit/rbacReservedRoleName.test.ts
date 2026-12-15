import type {Request, Response} from 'express';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const {createRole, updateRole} = vi.hoisted(() => ({
  createRole: vi.fn(),
  updateRole: vi.fn(),
}));

vi.mock('@/modules/rbac/rbac.service.js', () => ({
  rbacService: {createRole, updateRole},
}));

import {
  isReservedRoleName,
  rbacController,
} from '@/modules/rbac/rbac.controller.js';

function mockRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
    send() {
      return this;
    },
  };
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  createRole.mockResolvedValue({name: 'ok'});
  updateRole.mockResolvedValue({name: 'ok'});
});

describe('platform role names are reserved for tenant roles', () => {
  it.each([
    'master-admin',
    'Master-Admin',
    ' MASTER-ADMIN ',
    'master admin',
    'Master  Admin',
    'master_admin',
  ])('%j is reserved', name => {
    expect(isReservedRoleName(name)).toBe(true);
  });

  it.each(['Admin', 'Lab Master', 'Master Technician', 'Super Admin'])(
    '%j is allowed',
    name => {
      expect(isReservedRoleName(name)).toBe(false);
    },
  );

  it('createRole rejects a reserved name with 400 and stores nothing', async () => {
    const res = mockRes();
    await rbacController.createRole(
      {body: {name: 'Master-Admin'}} as Request,
      res as unknown as Response,
    );

    expect(res.statusCode).toBe(400);
    expect(createRole).not.toHaveBeenCalled();
  });

  it('updateRole cannot rename a role to a reserved name', async () => {
    const res = mockRes();
    await rbacController.updateRole(
      {
        params: {name: 'Front Desk'},
        body: {name: 'master-admin'},
      } as unknown as Request,
      res as unknown as Response,
    );

    expect(res.statusCode).toBe(400);
    expect(updateRole).not.toHaveBeenCalled();
  });

  it('createRole still accepts an ordinary name', async () => {
    const res = mockRes();
    await rbacController.createRole(
      {body: {name: 'Front Desk'}} as Request,
      res as unknown as Response,
    );

    expect(createRole).toHaveBeenCalled();
    expect(res.statusCode).toBe(201);
  });
});
