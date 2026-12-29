import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { updateService, deleteService, query } = vi.hoisted(() => ({
  updateService: vi.fn(),
  deleteService: vi.fn(),
  query: vi.fn(),
}));
vi.mock('@/modules/lab-services/lab-services.service.js', () => ({
  labServicesService: { updateService, deleteService },
}));
// The row and page are read with the real list SQL; only the database is faked.
vi.mock('@/db/pool.js', () => ({ pool: { query } }));
vi.mock('@/shared/services/timeZone.js', async (original) => ({
  ...(await original<object>()),
  databaseTimeZone: (tz: string | undefined) => Promise.resolve(tz ?? 'Asia/Kolkata'),
}));

import { LabServicesController } from '@/modules/lab-services/lab-services.controller.js';

const id = '3f2b6c1e-8a4d-4f7a-9b2c-1d5e6f7a8b9c';
const saved = { id, name: 'Blood Sugar', price: 200 };
const request = (query: Record<string, string> = {}) =>
  ({ query, params: { id }, body: { name: 'Blood Sugar', status: 'ACTIVE', price: 200 } }) as unknown as Request;
function respond() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}
const answer = (res: ReturnType<typeof respond>) => res.json.mock.calls[0]?.[0] as unknown;

/** The fake database: the summary query counts, any other returns `rows`. */
const database = (rows: object[], total = 13) =>
  query.mockImplementation((text: string) =>
    Promise.resolve({ rows: /COUNT\(\*\)/i.test(text) ? [{ total, overall: total }] : rows }),
  );
const lastValues = () => query.mock.calls.flatMap((c) => c[1] as unknown[]);

beforeEach(() => {
  vi.clearAllMocks();
  updateService.mockResolvedValue(saved);
  database([saved]);
});

describe('editing a lab service from the Lab Services table', () => {
  it('answers with the service alone when no list view is sent', async () => {
    const res = respond();
    await LabServicesController.update(request(), res as unknown as Response);
    expect(answer(res)).toEqual(saved);
    expect(query).not.toHaveBeenCalled();
  });

  it("adds the table's row and the figures for the view the table sent", async () => {
    const res = respond();
    await LabServicesController.update(
      request({ paged: 'true', page: '1', limit: '25', search: 'blood' }),
      res as unknown as Response,
    );
    const body = answer(res) as { list: { row: unknown; meta: { total: number } } };
    expect(body).toMatchObject(saved);
    expect(body.list.row).toEqual(saved);
    expect(body.list.meta.total).toBe(13);
    // The row is looked up by its id, within the search on screen.
    expect(lastValues()).toEqual(expect.arrayContaining([id, expect.stringContaining('blood')]));
  });

  it('says the row left the view when it no longer matches it', async () => {
    database([]);
    const res = respond();
    await LabServicesController.update(request({ paged: 'true', search: 'zzz' }), res as unknown as Response);
    expect((answer(res) as { list: { row: unknown } }).list.row).toBeNull();
  });

  it('still answers with the saved service when the figures cannot be worked out', async () => {
    query.mockRejectedValue(new Error('db down'));
    const res = respond();
    await LabServicesController.update(request({ paged: 'true' }), res as unknown as Response);
    expect(answer(res)).toEqual(saved);
  });
});

describe('deleting a lab service from the Lab Services table', () => {
  const rows = [{ id: 's2', name: 'Lipid Profile' }];
  beforeEach(() => {
    deleteService.mockResolvedValue(true);
    database(rows, 12);
  });

  it('answers with the message alone when no list view is sent', async () => {
    const res = respond();
    await LabServicesController.delete(request(), res as unknown as Response);
    expect(answer(res)).toEqual({ message: 'Lab service deleted successfully' });
    expect(query).not.toHaveBeenCalled();
  });

  it('adds the page the table shows now, with its figures', async () => {
    const res = respond();
    await LabServicesController.delete(
      request({ paged: 'true', page: '1', limit: '25' }),
      res as unknown as Response,
    );
    const body = answer(res) as { message: string; list: { data: unknown[]; meta: { total: number } } };
    expect(body.message).toBe('Lab service deleted successfully');
    expect(body.list.data).toEqual(rows);
    expect(body.list.meta.total).toBe(12);
  });

  it('leaves the page out when it is past the end now, so the table moves back itself', async () => {
    database([], 25);
    const res = respond();
    await LabServicesController.delete(
      request({ paged: 'true', page: '2', limit: '25' }),
      res as unknown as Response,
    );
    expect(answer(res)).toEqual({ message: 'Lab service deleted successfully' });
  });

  it('still answers that it was deleted when the page cannot be read', async () => {
    query.mockRejectedValue(new Error('db down'));
    const res = respond();
    await LabServicesController.delete(request({ paged: 'true' }), res as unknown as Response);
    expect(answer(res)).toEqual({ message: 'Lab service deleted successfully' });
  });
});
