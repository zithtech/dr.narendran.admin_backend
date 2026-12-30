import type { Request, Response } from 'express';
import * as inventoryService from '../inventory/inventory.service.js';
import * as service from './medicine_strengths.service.js';
import {
  type CreateMedicineStrengthInput,
  type QueryMedicineStrengthsInput,
  queryMedicineStrengthsSchema,
  type UpdateMedicineStrengthInput,
} from './medicine_strengths.schema.js';

export async function getById(req: Request, res: Response): Promise<void> {
  const result = await service.getById(req.params['id'] as string);
  res.json({ success: true, data: result });
}

export async function getByMedicineId(req: Request, res: Response): Promise<void> {
  const result = await service.getByMedicineId(req.params['medicineId'] as string);
  res.json({ success: true, data: result });
}

export async function listVariants(
  input: { query: QueryMedicineStrengthsInput },
  _req: Request,
  res: Response
): Promise<void> {
  const result = await service.listVariants(input.query);
  res.json({ success: true, ...result });
}

export async function createVariant(
  input: { body: CreateMedicineStrengthInput },
  _req: Request,
  res: Response
): Promise<void> {
  const result = await service.createVariant(input.body);
  res.status(201).json({ success: true, data: result });
}

/**
 * Updates a variant. When the inventory table sends its view along (`view=true` and the
 * same filters and page as its list request), the answer also holds `list`: the row as the
 * table shows it (null when it left the view), the view's total, and the figures of the
 * table's cards, so the table needs no more requests. Other callers get the same as before.
 */
export async function updateVariant(
  input: { params: { id: string }; body: UpdateMedicineStrengthInput },
  req: Request,
  res: Response
): Promise<void> {
  const result = await service.updateVariant(input.params.id, input.body);
  if (req.query['view'] !== 'true') {
    res.json({ success: true, data: result });
    return;
  }
  try {
    const view = queryMedicineStrengthsSchema.parse(req.query);
    const [change, summary] = await Promise.all([
      service.viewAfterChange(view, input.params.id),
      inventoryService.getSummaryStats(),
    ]);
    res.json({
      success: true,
      data: result,
      list: {
        row: change.row,
        meta: { total: change.total, overall: change.total, facets: {}, stats: {} },
        counts: { summary, all: summary.total_variants },
      },
    });
  } catch {
    // The edit is saved; without `list` the table loads its page itself.
    res.json({ success: true, data: result });
  }
}

export async function deleteVariant(req: Request, res: Response): Promise<void> {
  const result = await service.deleteVariant(req.params['id'] as string);
  res.json(result);
}
