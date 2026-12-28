import { describe, expect, it, vi } from 'vitest';

const list = vi.hoisted(() => vi.fn());
vi.mock('../../src/modules/onboarding/onboardingEmail.service.js', () => ({
  listOnboardingStatuses: list,
}));

import type { Request } from 'express';

import { withOnboardingSort } from '../../src/modules/onboarding/onboardingSort.js';

const spec = { base: 'SELECT * FROM patients', search: [], orderBy: 'r.id' };
const request = (sortBy?: string) => ({ query: { sortBy } }) as unknown as Request;

describe('withOnboardingSort', () => {
  it('leaves the list alone for other sorts', async () => {
    expect(await withOnboardingSort(request('name'), spec, 'patients')).toBe(spec);
    expect(list).not.toHaveBeenCalled();
  });

  it('joins the rank of each status', async () => {
    list.mockResolvedValue([
      { entityId: 'a', status: 'SENT' },
      { entityId: 'b', status: 'FAILED' },
    ]);
    const sorted = await withOnboardingSort(request('onboarding_email'), spec, 'patients');
    expect(sorted.params).toEqual([
      ['a', 'b'],
      [5, 0],
    ]);
    expect(sorted.sorts).toEqual({ onboarding_email: 'r._onboarding_rank' });
  });
});
