import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@/db/pool.js', () => ({ pool: { query } }));

import { patientTimelinesController } from '@/modules/patient_timelines/patientTimelines.controller.js';

const days = {
  monthFrom: '2026-11-30T18:30:00.000Z',
  lastFrom: '2026-10-31T18:30:00.000Z',
  lastTo: '2026-11-30T18:29:59.999Z',
  weekFrom: '2026-12-22T10:00:00.000Z',
};
const counts = { total: 51, active: 51, male: 4, female: 17, other: 0, month: 35, lastMonth: 10, week: 1 };
function respond() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}
const request = (q: Record<string, string>) => ({ query: q, user: { id: 'admin' } }) as unknown as Request;

beforeEach(() => {
  vi.clearAllMocks();
  query.mockResolvedValue({ rows: [counts] });
});

describe('Patient Timelines: the figures', () => {
  it('gives every figure in one query, with the days as parameters', async () => {
    const res = respond();
    await patientTimelinesController.getCounts(request(days), res as unknown as Response);
    expect(res.json).toHaveBeenCalledWith(counts);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]![1]).toEqual([days.monthFrom, days.lastFrom, days.lastTo, days.weekFrom]);
  });

  it('refuses days that are not times', async () => {
    const res = respond();
    await patientTimelinesController.getCounts(
      request({ ...days, monthFrom: 'soon' }),
      res as unknown as Response,
    );
    expect(res.status).toHaveBeenCalledWith(400);
    expect(query).not.toHaveBeenCalled();
  });
});
