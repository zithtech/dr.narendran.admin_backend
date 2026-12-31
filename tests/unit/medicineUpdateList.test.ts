import { beforeEach, describe, expect, it, vi } from 'vitest';

const updateMedicine = vi.hoisted(() => vi.fn());
const runPagedRowChange = vi.hoisted(() => vi.fn());
vi.mock('../../src/modules/medicines/medicines.service.js', () => ({ updateMedicine }));
vi.mock('../../src/shared/index.js', async (actual) => ({
  ...(await actual<object>()),
  runPagedRowChange,
}));

import * as controller from '../../src/modules/medicines/medicines.controller.js';

function respond() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}
const saved = { id: 'm1', medicine_name: 'Paracetamol', status: 'Inactive' };
const input = { params: { id: 'm1' }, body: { status: 'Inactive' } } as never;

beforeEach(() => {
  updateMedicine.mockReset().mockResolvedValue(saved);
  runPagedRowChange.mockReset();
});

describe('updating a medicine', () => {
  it('answers with the medicine alone when no list view is sent', async () => {
    const res = respond();
    await controller.updateMedicine(input, { query: {} } as never, res as never);
    expect(res.json).toHaveBeenCalledWith(saved);
    expect(runPagedRowChange).not.toHaveBeenCalled();
  });

  it("adds the table's row and figures for the view the table sent", async () => {
    const list = { row: { ...saved, variants: [] }, meta: { total: 120, stats: { active: 115 } } };
    runPagedRowChange.mockResolvedValue(list);
    const res = respond();
    const query = { paged: 'true', page: '2', limit: '25', filters: '{"status":["Active"]}' };
    await controller.updateMedicine(input, { query } as never, res as never);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ ...saved, list });
    const [, view, id] = runPagedRowChange.mock.calls[0] as [unknown, Record<string, unknown>, string];
    expect(id).toBe('m1');
    expect(view).toMatchObject({ page: 2, limit: 25, filters: { status: ['Active'] } });
  });

  it('still answers with the saved medicine when the figures cannot be worked out', async () => {
    runPagedRowChange.mockRejectedValue(new Error('db down'));
    const res = respond();
    await controller.updateMedicine(input, { query: { paged: 'true' } } as never, res as never);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(saved);
  });
});
