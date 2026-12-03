import type { Request, Response } from 'express';

import { logger } from '@/lib/logger.js';
import { rbacService } from '@/modules/rbac/rbac.service.js';

import {
  type BulkCategory,
  BulkSendInProgressError,
  getBulkSendStatus,
  previewBulkSend,
  startBulkSend,
} from './onboardingEmail.jobs.js';
import type { OnboardingScope } from './onboardingEmail.repository.js';
import {
  listOnboardingStatuses,
  OnboardingSendError,
  sendOnboardingEmailForEntity,
} from './onboardingEmail.service.js';

const SEND_ERROR_STATUS: Record<OnboardingSendError['reason'], number> = {
  NOT_FOUND: 404,
  NO_LOGIN: 400,
  NO_EMAIL: 400,
  INVALID_EMAIL: 400,
  ALREADY_SENT: 409,
  IN_PROGRESS: 409,
};

const ENTITY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Handlers are built per table so each route can carry its own permission check. */
export function onboardingStatusHandlers(scope: OnboardingScope) {
  return {
    async list(_req: Request, res: Response) {
      try {
        res.json(await listOnboardingStatuses(scope));
      } catch (err) {
        const missingTable = (err as { code?: string } | null)?.code === '42P01';
        logger.error({ err, scope }, '[Onboarding] Failed to load onboarding email statuses');
        res.status(missingTable ? 503 : 500).json({
          error: missingTable
            ? 'Onboarding email tracking is not set up yet. Run the database migrations.'
            : 'Failed to load onboarding email status',
        });
      }
    },

    async send(req: Request, res: Response) {
      const entityId = String(req.params['id'] ?? '');
      if (!ENTITY_ID_PATTERN.test(entityId)) {
        res.status(400).json({ error: 'Invalid id' });
        return;
      }
      try {
        res.json(await sendOnboardingEmailForEntity(scope, entityId, req.user?.id));
      } catch (err) {
        if (err instanceof OnboardingSendError) {
          res.status(SEND_ERROR_STATUS[err.reason]).json({ error: err.message, reason: err.reason });
          return;
        }
        logger.error({ err, scope, entityId }, '[Onboarding] Send failed');
        res.status(500).json({ error: 'Failed to send the onboarding email' });
      }
    },
  };
}

const CATEGORY_MODULE: Record<BulkCategory, string> = {
  patients: 'PATIENTS',
  doctors: 'DOCTORS',
  user_accounts: 'USERS',
};

/** Bulk sends only reach the categories the caller may update. */
async function permittedCategories(req: Request): Promise<BulkCategory[]> {
  const roleName = req.user?.rbacRole ?? req.user?.role ?? '';
  const categories: BulkCategory[] = [];
  for (const category of Object.keys(CATEGORY_MODULE) as BulkCategory[]) {
    if (await rbacService.hasPermission(roleName, CATEGORY_MODULE[category], 'update')) {
      categories.push(category);
    }
  }
  return categories;
}

export const bulkSendHandlers = {
  async preview(req: Request, res: Response) {
    try {
      const categories = await permittedCategories(req);
      res.json({ categories, ...(await previewBulkSend(categories)) });
    } catch (err) {
      logger.error({ err }, '[Onboarding] Failed to preview bulk send');
      res.status(500).json({ error: 'Failed to count pending onboarding emails' });
    }
  },

  async start(req: Request, res: Response) {
    try {
      const categories = await permittedCategories(req);
      if (categories.length === 0) {
        res.status(403).json({ error: 'You do not have permission to send onboarding emails.' });
        return;
      }
      res.status(202).json(await startBulkSend(categories, req.user?.id));
    } catch (err) {
      if (err instanceof BulkSendInProgressError) {
        res.status(409).json({ error: err.message, summary: err.summary });
        return;
      }
      logger.error({ err }, '[Onboarding] Failed to start bulk send');
      res.status(500).json({ error: 'Failed to start sending onboarding emails' });
    }
  },

  status(_req: Request, res: Response) {
    res.json(getBulkSendStatus());
  },
};
