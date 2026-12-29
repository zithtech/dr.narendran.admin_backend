import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { update, remove, query } = vi.hoisted(() => ({
  update: vi.fn(),
  remove: vi.fn(),
  query: vi.fn(),
}));
vi.mock('@/modules/client_portals/client_portals.service.js', () => ({
  clientPortalsService: { update, delete: remove },
}));
// Rows and pages are read with the real list SQL; only the database is faked.
vi.mock('@/db/pool.js', () => ({ pool: { query } }));
vi.mock('@/shared/services/timeZone.js', async (original) => ({
  ...(await original<object>()),
  databaseTimeZone: (tz: string | undefined) => Promise.resolve(tz ?? 'Asia/Kolkata'),
}));

import { clientPortalsController } from '@/modules/client_portals/client_portals.controller.js';

const id = '3f2b6c1e-8a4d-4f7a-9b2c-1d5e6f7a8b9c';
const saved = { id, username: 'city_lab', email: 'new@lab.com', status: 'ACTIVE' };
const request = (q: Record<string, string> = {}) =>
  ({
    query: q,
    params: { id },
    body: { username: 'city_lab', email: 'new@lab.com', status: 'ACTIVE' },
    headers: { origin: 'https://admin.example.com' },
    get: () => undefined,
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
const database = (rows: object[], total = 12) =>
  query.mockImplementation((text: string) =>
    Promise.resolve({ rows: /COUNT\(\*\)/i.test(text) ? [{ total, overall: total }] : rows }),
  );
const view = { paged: 'true', page: '1', limit: '25' };

beforeEach(() => {
  vi.clearAllMocks();
  update.mockResolvedValue(saved);
  remove.mockResolvedValue(undefined);
  database([{ id, lab_name: 'City Diagnostics', email: 'new@lab.com' }]);
});

describe('Client Portals: an edit', () => {
  it('answers with the account alone when no list view is sent', async () => {
    const res = respond();
    await clientPortalsController.update(request(), res as unknown as Response);
    expect(answer(res)).toEqual(saved);
    expect(query).not.toHaveBeenCalled();
  });

  it("adds the table's row, with its login link, and the view's figures", async () => {
    const res = respond();
    await clientPortalsController.update(request(view), res as unknown as Response);
    expect(answer(res)).toMatchObject(saved);
    expect(answer(res)?.list?.row).toMatchObject({ id, lab_name: 'City Diagnostics' });
    expect(answer(res)?.list?.row?.['login_url']).toEqual(expect.any(String));
    expect(answer(res)?.list?.meta.total).toBe(12);
  });
});

describe('Client Portals: a delete', () => {
  it('answers 204 with nothing when no list view is sent', async () => {
    const res = respond();
    await clientPortalsController.delete(request(), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(204);
    expect(res.json).not.toHaveBeenCalled();
  });

  it('answers with the page the table shows now, each row with its login link', async () => {
    database([{ id: 'p2', lab_name: 'Ah Labs' }], 11);
    const res = respond();
    await clientPortalsController.delete(request(view), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(answer(res)?.list?.data).toEqual([
      expect.objectContaining({ id: 'p2', lab_name: 'Ah Labs', login_url: expect.any(String) }),
    ]);
    expect(answer(res)?.list?.meta.total).toBe(11);
  });

  it('still answers 204 when the page cannot be read', async () => {
    query.mockRejectedValue(new Error('db down'));
    const res = respond();
    await clientPortalsController.delete(request(view), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(204);
  });
});
