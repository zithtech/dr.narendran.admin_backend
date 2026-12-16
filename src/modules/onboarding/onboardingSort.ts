import type { Request } from 'express';

import type { PagedListSpec } from '@/shared/index.js';

import type { OnboardingScope } from './onboardingEmail.repository.js';
import { listOnboardingStatuses, type OnboardingDisplayStatus } from './onboardingEmail.service.js';

/** Id of the "Onboarding Email Status" column on the Patients, Doctors and User Accounts tables. */
export const ONBOARDING_SORT = 'onboarding_email';

/** What needs attention first. */
const RANK: Record<OnboardingDisplayStatus, number> = {
  FAILED: 0,
  NO_EMAIL: 1,
  SENDING: 2,
  PENDING: 3,
  NOT_SENT: 4,
  SENT: 5,
};
const UNKNOWN_RANK = 6;

/**
 * Lets a list sort by the onboarding status. That status is worked out in code from several
 * tables, so it is only looked up, and joined to the list, when this sort is asked for.
 * The list must have no parameters of its own.
 */
export async function withOnboardingSort(
  req: Request,
  spec: PagedListSpec,
  scope: OnboardingScope,
): Promise<PagedListSpec> {
  if (req.query['sortBy'] !== ONBOARDING_SORT) return spec;
  const statuses = await listOnboardingStatuses(scope);
  return {
    ...spec,
    base: `
      SELECT list.*, COALESCE(onboarding.rank, ${UNKNOWN_RANK}) AS _onboarding_rank
        FROM (${spec.base}) list
        LEFT JOIN unnest($1::text[], $2::int[]) AS onboarding(entity_id, rank)
          ON onboarding.entity_id = list.id::text`,
    params: [statuses.map((s) => s.entityId), statuses.map((s) => RANK[s.status])],
    sorts: { ...spec.sorts, [ONBOARDING_SORT]: 'r._onboarding_rank' },
  };
}
