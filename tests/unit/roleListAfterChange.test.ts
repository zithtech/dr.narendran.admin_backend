import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getRoles, updateRole, deleteRole } = vi.hoisted(() => ({
  getRoles: vi.fn(),
  updateRole: vi.fn(),
  deleteRole: vi.fn(),
}));
vi.mock('@/modules/rbac/rbac.service.js', () => ({
  rbacService: { getRoles, updateRole, deleteRole },
}));

import { rbacController } from '@/modules/rbac/rbac.controller.js';

const role = (name: string, over: object = {}) => ({
  name,
  description: '',
  is_system_role: false,
  created_at: '2026-12-01T10:00:00.000Z',
  permissions: [],
  ...over,
});
const request = (q: Record<string, string> = {}, name = 'DOCTOR') =>
  ({
    query: q,
    params: { name },
    body: { name: 'Doctors', description: 'Renamed', permissions: [] },
  }) as unknown as Request;
function respond() {
  const res = { status: vi.fn(), json: vi.fn(), send: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}
type Answer = Record<string, unknown> & {
  list?: { row?: Record<string, unknown> | null; data?: Record<string, unknown>[]; meta: { total: number } };
};
const answer = (res: ReturnType<typeof respond>) => res.json.mock.calls[0]?.[0] as Answer | undefined;
const view = { paged: 'true', page: '1', limit: '25', tz: 'Asia/Kolkata' };

beforeEach(() => {
  vi.clearAllMocks();
  updateRole.mockResolvedValue(role('Doctors', { description: 'Renamed' }));
  deleteRole.mockResolvedValue(true);
  getRoles.mockResolvedValue([role('ADMIN'), role('Doctors', { description: 'Renamed' })]);
});

describe('Roles: the paged list', () => {
  it('gives each row its name as id, as the table identifies roles', async () => {
    const res = respond();
    await rbacController.getRoles(request(view), res as unknown as Response);
    const body = answer(res) as { data: { id: string; name: string }[] };
    expect(body.data.map((r) => [r.id, r.name])).toEqual([
      ['ADMIN', 'ADMIN'],
      ['Doctors', 'Doctors'],
    ]);
  });
});

describe('Roles: an edit', () => {
  it('answers with the role alone when no list view is sent', async () => {
    const res = respond();
    await rbacController.updateRole(request(), res as unknown as Response);
    expect(answer(res)).toEqual(role('Doctors', { description: 'Renamed' }));
    expect(getRoles).not.toHaveBeenCalled();
  });

  it('adds the row under its new name, and the figures, after a rename', async () => {
    const res = respond();
    await rbacController.updateRole(request(view), res as unknown as Response);
    expect(answer(res)?.list?.row).toMatchObject({ id: 'Doctors', name: 'Doctors', description: 'Renamed' });
    expect(answer(res)?.list?.meta).toMatchObject({ total: 2, overall: 2 });
  });

  it('still answers with the role when the list cannot be read', async () => {
    getRoles.mockRejectedValue(new Error('db down'));
    const res = respond();
    await rbacController.updateRole(request(view), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(answer(res)).toEqual(role('Doctors', { description: 'Renamed' }));
  });
});

describe('Roles: a delete', () => {
  it('answers 204 with nothing when no list view is sent', async () => {
    const res = respond();
    await rbacController.deleteRole(request(), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(204);
    expect(res.json).not.toHaveBeenCalled();
  });

  it('answers with the page the table shows now', async () => {
    getRoles.mockResolvedValue([role('ADMIN')]);
    const res = respond();
    await rbacController.deleteRole(request(view), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(answer(res)?.list?.data).toEqual([expect.objectContaining({ id: 'ADMIN' })]);
    expect(answer(res)?.list?.meta.total).toBe(1);
  });

  it('still answers 204 when the page cannot be read', async () => {
    getRoles.mockRejectedValue(new Error('db down'));
    const res = respond();
    await rbacController.deleteRole(request(view), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(204);
  });
});
