import type { Request, Response } from 'express';
import type { ZodType } from 'zod';

import { UnauthorizedError, ValidationError } from '@/http/errors.js';
import { DEFAULT_TENANT_ID } from '@/modules/attendance/attendance.repository.js';
import {
  arrayPageAfterDelete,
  arrayRowAfterEdit,
  sendPagedArray,
  sendPagedList,
  wantsPagedList,
} from '@/shared/index.js';

import { assignmentListSpec, peopleListSpec, shiftListSpec, toAssignmentRecords } from './shifts.list.js';
import {
  assignmentInputSchema,
  assignmentUpdateSchema,
  cancelAssignmentSchema,
  shiftInputSchema,
} from './shifts.schema.js';
import * as service from './shifts.service.js';

function parse<T>(schema: ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    const issues = result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    throw new ValidationError(issues[0]?.message ?? 'Invalid request.', { details: { issues } });
  }
  return result.data;
}

const actor = (req: Request): string | null => req.user?.id ?? null;
const q = (req: Request, key: string): string | undefined => {
  const v = req.query[key];
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
};
const idParam = (req: Request): string => String(req.params['id'] ?? '');

// Shifts
export async function listShifts(req: Request, res: Response): Promise<void> {
  if (wantsPagedList(req)) {
    await sendPagedArray(req, res, () => service.listShifts(), shiftListSpec);
    return;
  }
  res.json({ status: 'success', data: await service.listShifts() });
}

export async function getShift(req: Request, res: Response): Promise<void> {
  res.json({ status: 'success', data: await service.getShift(idParam(req)) });
}

/**
 * After a shift is changed from the Shifts table (it sends its view, `paged=true`): the row or
 * page the table shows now and the reference data (roles and departments come from the shifts
 * too), so the page need not load either again. `change`: the edited shift's id, 'deleted', or
 * 'created' (only the meta: the page loads a new shift's place itself). Nothing when no view
 * was sent; a part that cannot be read is left out, and the page then loads it itself.
 */
async function afterShiftChange(req: Request, change: string) {
  if (!wantsPagedList(req)) return {};
  const [all, shiftMeta] = await Promise.all([
    change === 'created' ? null : service.listShifts().catch(() => null),
    service.getMeta().catch(() => null),
  ]);
  const list = !all
    ? null
    : change === 'deleted'
      ? arrayPageAfterDelete(req, all, shiftListSpec)
      : arrayRowAfterEdit(req, all, shiftListSpec, (s) => s.id, change);
  return { ...(list ? { list } : {}), ...(shiftMeta ? { shiftMeta } : {}) };
}

export async function createShift(req: Request, res: Response): Promise<void> {
  const shift = await service.createShift(parse(shiftInputSchema, req.body), actor(req));
  res.status(201).json({ status: 'success', data: shift, ...(await afterShiftChange(req, 'created')) });
}

export async function updateShift(req: Request, res: Response): Promise<void> {
  const shift = await service.updateShift(idParam(req), parse(shiftInputSchema, req.body), actor(req));
  res.json({ status: 'success', data: shift, ...(await afterShiftChange(req, idParam(req))) });
}

export async function setShiftStatus(req: Request, res: Response): Promise<void> {
  const active = (req.body as { isActive?: unknown } | undefined)?.isActive;
  if (typeof active !== 'boolean') throw new ValidationError('isActive must be true or false.');
  const shift = await service.setShiftStatus(idParam(req), active, actor(req));
  res.json({ status: 'success', data: shift, ...(await afterShiftChange(req, idParam(req))) });
}

export async function deleteShift(req: Request, res: Response): Promise<void> {
  await service.deleteShift(idParam(req));
  res.json({ status: 'success', ...(await afterShiftChange(req, 'deleted')) });
}

// Reference data, people, calendar
export async function getMeta(_req: Request, res: Response): Promise<void> {
  res.json({ status: 'success', data: await service.getMeta() });
}

const peopleFilters = (req: Request): service.PeopleFilters => ({
  role: q(req, 'role'),
  department: q(req, 'department'),
  branchId: q(req, 'branchId'),
  userId: q(req, 'userId'),
  search: q(req, 'search'),
});

export async function listPeople(req: Request, res: Response): Promise<void> {
  if (wantsPagedList(req)) {
    const load = async () => (await service.listPeople(q(req, 'date'), {})).users;
    await sendPagedArray(req, res, load, peopleListSpec);
    return;
  }
  res.json({ status: 'success', data: await service.listPeople(q(req, 'date'), peopleFilters(req)) });
}

export async function getCalendar(req: Request, res: Response): Promise<void> {
  const from = q(req, 'from') ?? '';
  const to = q(req, 'to') ?? '';
  res.json({ status: 'success', data: await service.getCalendar(from, to, peopleFilters(req)) });
}

export async function getMyShift(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new UnauthorizedError('Authentication required.');
  res.json({ status: 'success', data: await service.getMyShift(req.user.id, q(req, 'date')) });
}

// Assignments
export async function listAssignments(req: Request, res: Response): Promise<void> {
  if (wantsPagedList(req)) {
    // Filtered, counted and paged in SQL; only the page's rows are completed here.
    await sendPagedList(req, res, assignmentListSpec(DEFAULT_TENANT_ID), async (rows) => {
      const shifts = await service.listShifts();
      const names = new Map(shifts.map((s) => [s.id, { name: s.name, code: s.code ?? null }]));
      return toAssignmentRecords(rows, names);
    });
    return;
  }
  const limit = Number(q(req, 'limit') ?? 500);
  const data = await service.listAssignmentHistory({
    userId: q(req, 'userId'),
    shiftId: q(req, 'shiftId'),
    type: q(req, 'type'),
    status: q(req, 'status'),
    from: q(req, 'from'),
    to: q(req, 'to'),
    limit: Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 2000) : 500,
  });
  res.json({ status: 'success', data });
}

export async function createAssignments(req: Request, res: Response): Promise<void> {
  const result = await service.createAssignments(parse(assignmentInputSchema, req.body), actor(req));
  res.status(result.dryRun ? 200 : 201).json({ status: 'success', data: result });
}

export async function updateAssignment(req: Request, res: Response): Promise<void> {
  const body = parse(assignmentUpdateSchema, req.body);
  res.json({ status: 'success', data: await service.updateAssignment(idParam(req), body) });
}

export async function cancelAssignment(req: Request, res: Response): Promise<void> {
  const { reason } = parse(cancelAssignmentSchema, req.body);
  await service.cancelAssignment(idParam(req), actor(req), reason);
  res.json({ status: 'success' });
}
