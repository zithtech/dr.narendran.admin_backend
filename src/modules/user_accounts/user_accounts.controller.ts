import type {Request, Response} from 'express';
import {z} from 'zod';

import {ValidationError} from '@/http/errors.js';
import {
  pagedListAfterDelete,
  type PagedListSpec,
  pagedRowAfterEdit,
  sendPagedList,
  wantsPagedList,
} from '@/shared/index.js';

import {listOnboardingStatuses, type OnboardingStatusItem} from '../onboarding/onboardingEmail.service.js';
import {withOnboardingSort} from '../onboarding/onboardingSort.js';
import {userAccountListSpec} from './user_accounts.list.js';
import {
  createUserAccountSchema,
  updateUserAccountSchema,
  userAccountParamIdSchema,
} from './user_accounts.schema.js';
import {userAccountsService} from './user_accounts.service.js';

/**
 * The account's onboarding email status after an edit (a new username can make it
 * sendable, or not): sent with the table's row so the table need not reload the statuses.
 */
async function onboardingAfterEdit(id: string): Promise<OnboardingStatusItem | null> {
  try {
    return (await listOnboardingStatuses('user_accounts', id))[0] ?? null;
  } catch {
    return null;
  }
}

/** The table's list, sorted by email status when it asks; null on failure (the change is saved). */
async function listSpecOrNull(req: Request): Promise<PagedListSpec | null> {
  try {
    return await withOnboardingSort(req, userAccountListSpec, 'user_accounts');
  } catch {
    return null;
  }
}

export const UserAccountsController = {
  async getAll(req: Request, res: Response) {
    if (wantsPagedList(req)) {
      const spec = await withOnboardingSort(req, userAccountListSpec, 'user_accounts');
      await sendPagedList(req, res, spec);
      return;
    }
    try {
      const userAccounts = await userAccountsService.getAllUserAccounts();
      res.json(userAccounts);
    } catch (err: any) {
      res.status(500).json({error: 'Failed to fetch user accounts'});
    }
  },

  async create(req: Request, res: Response) {
    try {
      const data = createUserAccountSchema.parse(req.body);
      const userAccount = await userAccountsService.createUserAccount(data);
      res.status(201).json(userAccount);
    } catch (err: unknown) {
      if (err instanceof z.ZodError) {
        res.status(400).json({error: (err as any).issues[0].message, errors: err.issues});
        return;
      }
      if (err instanceof ValidationError) {
        res.status(400).json({error: err.message});
        return;
      }
      // Check for unique constraint violation on username
      if ((err as any).code === '23505') {
        res.status(400).json({error: 'Username already exists'});
        return;
      }
      res.status(500).json({error: 'Failed to create user account'});
    }
  },

  async update(req: Request, res: Response) {
    try {
      const paramResult = userAccountParamIdSchema.safeParse(req.params);
      if (!paramResult.success) {
        res.status(400).json({error: paramResult.error.issues[0]?.message || 'Invalid user account ID'});
        return;
      }
      const data = updateUserAccountSchema.parse(req.body);
      const userAccount = await userAccountsService.updateUserAccount({
        id: paramResult.data.id,
        ...data,
      });
      if (!userAccount) {
        res.status(404).json({error: 'User account not found'});
        return;
      }
      // With the table's view (paged=true): its row and figures, and the row's email status.
      if (!wantsPagedList(req)) {
        res.json(userAccount);
        return;
      }
      const spec = await listSpecOrNull(req);
      const [list, onboarding] = await Promise.all([
        spec ? pagedRowAfterEdit(req, spec, paramResult.data.id) : null,
        onboardingAfterEdit(paramResult.data.id),
      ]);
      res.json({...userAccount, ...(list ? {list} : {}), ...(onboarding ? {onboarding} : {})});
    } catch (err: unknown) {
      if (err instanceof z.ZodError) {
        res.status(400).json({error: (err as any).issues[0].message, errors: err.issues});
        return;
      }
      if (err instanceof ValidationError) {
        res.status(400).json({error: err.message});
        return;
      }
      if ((err as any).code === '23505') {
        res.status(400).json({error: 'Username already exists'});
        return;
      }
      res.status(500).json({error: 'Failed to update user account'});
    }
  },

  async delete(req: Request, res: Response) {
    try {
      const paramResult = userAccountParamIdSchema.safeParse(req.params);
      if (!paramResult.success) {
        res.status(400).json({error: paramResult.error.issues[0]?.message || 'Invalid user account ID'});
        return;
      }
      const success = await userAccountsService.deleteUserAccount(paramResult.data.id);
      if (!success) {
        res.status(404).json({error: 'User account not found'});
        return;
      }
      // With the table's view (paged=true): the page it shows now, instead of a second request.
      const spec = wantsPagedList(req) ? await listSpecOrNull(req) : null;
      const list = spec ? await pagedListAfterDelete(req, spec) : null;
      if (!list) {
        res.status(204).send();
        return;
      }
      res.status(200).json({list});
    } catch (err: unknown) {
      res.status(500).json({error: 'Failed to delete user account'});
    }
  },
};
