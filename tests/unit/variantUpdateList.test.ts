import { beforeEach, describe, expect, it, vi } from 'vitest';

const strengths = vi.hoisted(() => ({
  updateVariant: vi.fn(),
  viewAfterChange: vi.fn(),
  listVariants: vi.fn(),
}));
const inventory = vi.hoisted(() => ({ getSummaryStats: vi.fn() }));
vi.mock('../../src/modules/medicine_strengths/medicine_strengths.service.js', () => strengths);
vi.mock('../../src/modules/inventory/inventory.service.js', () => inventory);

import * as controller from '../../src/modules/medicine_strengths/medicine_strengths.controller.js';

const ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const saved = { id: ID, strength: '500', available_quantity: 20 };
const input = { params: { id: ID }, body: { strength: '500' } } as never;
const respond = () => ({ json: vi.fn() });

beforeEach(() => {
  vi.clearAllMocks();
  strengths.updateVariant.mockResolvedValue(saved);
});

describe('updating a strength variant', () => {
  it('answers as before when the table sends no view', async () => {
    const res = respond();
    await controller.updateVariant(input, { query: {} } as never, res as never);
    expect(res.json).toHaveBeenCalledWith({ success: true, data: saved });
    expect(strengths.viewAfterChange).not.toHaveBeenCalled();
  });

  it("adds the table's row, its total and the cards' figures for the view sent", async () => {
    strengths.viewAfterChange.mockResolvedValue({ row: { ...saved, medicine_name: 'Paracetamol' }, total: 580 });
    inventory.getSummaryStats.mockResolvedValue({ total_variants: 605, total_active_variants: 600 });
    const res = respond();
    const query = { view: 'true', page: '2', limit: '25', status: 'ACTIVE', stock_status: 'IN_STOCK' };
    await controller.updateVariant(input, { query } as never, res as never);

    expect(strengths.viewAfterChange).toHaveBeenCalledWith(
      expect.objectContaining({ page: 2, limit: 25, status: 'ACTIVE', stock_status: 'IN_STOCK' }),
      ID,
    );
    expect(strengths.listVariants).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: saved,
      list: {
        row: { ...saved, medicine_name: 'Paracetamol' },
        meta: { total: 580, overall: 580, facets: {}, stats: {} },
        counts: { summary: { total_variants: 605, total_active_variants: 600 }, all: 605 },
      },
    });
  });

  it('still answers with the saved variant when the figures cannot be worked out', async () => {
    strengths.viewAfterChange.mockRejectedValue(new Error('db down'));
    inventory.getSummaryStats.mockResolvedValue({});
    const res = respond();
    await controller.updateVariant(input, { query: { view: 'true' } } as never, res as never);
    expect(res.json).toHaveBeenCalledWith({ success: true, data: saved });
  });
});
