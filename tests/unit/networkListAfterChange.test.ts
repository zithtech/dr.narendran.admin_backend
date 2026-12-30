import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { updateLab, deleteLab, updateMedical, deleteMedical, query } = vi.hoisted(() => ({
  updateLab: vi.fn(),
  deleteLab: vi.fn(),
  updateMedical: vi.fn(),
  deleteMedical: vi.fn(),
  query: vi.fn(),
}));
vi.mock('@/modules/labs/labs.service.js', async (original) => ({
  ...(await original<object>()),
  labsService: { updateLab, deleteLab },
}));
vi.mock('@/modules/linked_medicals/linked_medicals.service.js', () => ({
  linkedMedicalsService: { update: updateMedical, delete: deleteMedical },
}));
// Rows and pages are read with the real list SQL; only the database is faked.
vi.mock('@/db/pool.js', () => ({ pool: { query } }));
vi.mock('@/shared/services/timeZone.js', async (original) => ({
  ...(await original<object>()),
  databaseTimeZone: (tz: string | undefined) => Promise.resolve(tz ?? 'Asia/Kolkata'),
}));

import { LabsController } from '@/modules/labs/labs.controller.js';
import { linkedMedicalsController } from '@/modules/linked_medicals/linked_medicals.controller.js';

const body = { name: 'Fafa Labs', phone: '9876543210', status: 'ACTIVE' };
const request = (query: Record<string, string> = {}) =>
  ({ query, params: { id: 'x1' }, body }) as unknown as Request;
function respond() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}
const answer = (res: ReturnType<typeof respond>) =>
  res.json.mock.calls[0]?.[0] as Record<string, unknown> & {
    list?: { row?: unknown; data?: unknown[]; meta: { total: number } };
  };
const database = (rows: object[], total = 17) =>
  query.mockImplementation((text: string) =>
    Promise.resolve({ rows: /COUNT\(\*\)/i.test(text) ? [{ total, overall: total }] : rows }),
  );
const view = { paged: 'true', page: '1', limit: '25' };

const tables = [
  {
    name: 'Linked Labs',
    update: (req: Request, res: Response) => LabsController.update(req, res),
    remove: (req: Request, res: Response) => LabsController.delete(req, res),
    saved: () => updateLab,
    deleted: () => deleteLab,
  },
  {
    name: 'Linked Medicals',
    update: (req: Request, res: Response) => linkedMedicalsController.update(req, res),
    remove: (req: Request, res: Response) => linkedMedicalsController.delete(req, res),
    saved: () => updateMedical,
    deleted: () => deleteMedical,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  for (const t of tables) {
    t.saved().mockResolvedValue({ id: 'x1', ...body });
    t.deleted().mockResolvedValue(true);
  }
  database([{ id: 'x1', name: 'Fafa Labs' }]);
});

describe.each(tables)('$name', (t) => {
  it('an edit answers with the record alone when no list view is sent', async () => {
    const res = respond();
    await t.update(request(), res as unknown as Response);
    expect(answer(res)).toEqual({ id: 'x1', ...body });
    expect(query).not.toHaveBeenCalled();
  });

  it("an edit adds the table's row and figures for the view the table sent", async () => {
    const res = respond();
    await t.update(request(view), res as unknown as Response);
    expect(answer(res)).toMatchObject({ id: 'x1', name: 'Fafa Labs' });
    expect(answer(res).list).toEqual(
      expect.objectContaining({ row: { id: 'x1', name: 'Fafa Labs' } }),
    );
    expect(answer(res).list?.meta.total).toBe(17);
  });

  it('a delete adds the page the table shows now', async () => {
    database([{ id: 'x2', name: 'Next Lab' }], 16);
    const res = respond();
    await t.remove(request(view), res as unknown as Response);
    expect(answer(res)).toMatchObject({ status: 'success', id: 'x1' });
    expect(answer(res).list?.data).toEqual([{ id: 'x2', name: 'Next Lab' }]);
    expect(answer(res).list?.meta.total).toBe(16);
  });

  it('a delete still answers that it was done when the page cannot be read', async () => {
    query.mockRejectedValue(new Error('db down'));
    const res = respond();
    await t.remove(request(view), res as unknown as Response);
    expect(answer(res)).toMatchObject({ status: 'success', id: 'x1' });
    expect(answer(res).list).toBeUndefined();
  });
});
