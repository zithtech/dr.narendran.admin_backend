import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { update, remove, query, statuses } = vi.hoisted(() => ({
  update: vi.fn(),
  remove: vi.fn(),
  query: vi.fn(),
  statuses: vi.fn(),
}));
vi.mock('@/modules/user_accounts/user_accounts.service.js', () => ({
  userAccountsService: { updateUserAccount: update, deleteUserAccount: remove },
}));
vi.mock('@/modules/onboarding/onboardingEmail.service.js', async (original) => ({
  ...(await original<object>()),
  listOnboardingStatuses: statuses,
}));
// Rows and pages are read with the real list SQL; only the database is faked.
vi.mock('@/db/pool.js', () => ({ pool: { query } }));
vi.mock('@/shared/services/timeZone.js', async (original) => ({
  ...(await original<object>()),
  databaseTimeZone: (tz: string | undefined) => Promise.resolve(tz ?? 'Asia/Kolkata'),
}));

import { UserAccountsController } from '@/modules/user_accounts/user_accounts.controller.js';

const id = '3f2b6c1e-8a4d-4f7a-9b2c-1d5e6f7a8b9c';
const saved = { id, username: 'renamed@clinic.com', role: 'ADMIN', status: 'ACTIVE' };
const emailStatus = { entityId: id, status: 'NOT_SENT', canSend: true };
const request = (q: Record<string, string> = {}) =>
  ({
    query: q,
    params: { id },
    body: { username: 'renamed@clinic.com', role: 'ADMIN', status: 'ACTIVE' },
  }) as unknown as Request;
function respond() {
  const res = { status: vi.fn(), json: vi.fn(), send: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}
type Answer = Record<string, unknown> & {
  list?: { row?: Record<string, unknown> | null; data?: Record<string, unknown>[]; meta: { total: number } };
  onboarding?: unknown;
};
const answer = (res: ReturnType<typeof respond>) => res.json.mock.calls[0]?.[0] as Answer | undefined;
const database = (rows: object[], total = 31) =>
  query.mockImplementation((text: string) =>
    Promise.resolve({ rows: /COUNT\(\*\)/i.test(text) ? [{ total, overall: total }] : rows }),
  );
const view = { paged: 'true', page: '1', limit: '25' };

beforeEach(() => {
  vi.clearAllMocks();
  update.mockResolvedValue(saved);
  remove.mockResolvedValue(true);
  statuses.mockResolvedValue([emailStatus]);
  database([{ id, username: 'renamed@clinic.com', role: 'ADMIN' }]);
});

describe('User Accounts: an edit', () => {
  it('answers with the account alone when no list view is sent', async () => {
    const res = respond();
    await UserAccountsController.update(request(), res as unknown as Response);
    expect(answer(res)).toEqual(saved);
    expect(query).not.toHaveBeenCalled();
    expect(statuses).not.toHaveBeenCalled();
  });

  it("adds the table's row, the view's figures and the row's email status", async () => {
    const res = respond();
    await UserAccountsController.update(request(view), res as unknown as Response);
    expect(answer(res)).toMatchObject(saved);
    expect(answer(res)?.list?.row).toMatchObject({ id, username: 'renamed@clinic.com' });
    expect(answer(res)?.list?.meta.total).toBe(31);
    expect(answer(res)?.onboarding).toEqual(emailStatus);
    expect(statuses).toHaveBeenCalledWith('user_accounts', id);
  });

  it('still answers with the saved account when the list and status cannot be read', async () => {
    query.mockRejectedValue(new Error('db down'));
    statuses.mockRejectedValue(new Error('db down'));
    const res = respond();
    await UserAccountsController.update(request(view), res as unknown as Response);
    expect(res.status).not.toHaveBeenCalled();
    expect(answer(res)).toEqual(saved);
  });
});

describe('User Accounts: a delete', () => {
  it('answers 204 with nothing when no list view is sent', async () => {
    const res = respond();
    await UserAccountsController.delete(request(), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(204);
    expect(res.json).not.toHaveBeenCalled();
  });

  it('answers with the page the table shows now', async () => {
    database([{ id: 'u2', username: 'second@clinic.com' }], 30);
    const res = respond();
    await UserAccountsController.delete(request(view), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(answer(res)?.list?.data).toEqual([expect.objectContaining({ id: 'u2' })]);
    expect(answer(res)?.list?.meta.total).toBe(30);
  });

  it('still answers 204 when the page cannot be read, even sorted by email status', async () => {
    statuses.mockRejectedValue(new Error('db down'));
    const res = respond();
    await UserAccountsController.delete(request({ ...view, sortBy: 'onboarding_email' }), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(204);
  });

  it('answers 404 when the account does not exist', async () => {
    remove.mockResolvedValue(false);
    const res = respond();
    await UserAccountsController.delete(request(view), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(404);
  });
});
