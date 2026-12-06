import { Router } from 'express';

import { requirePermission } from '@/http/middleware/rbac.middleware.js';

import { referralsController } from './referrals.controller.js';

export const referralsRouter = Router();

referralsRouter.get('/', requirePermission('REFERRALS', 'read'), referralsController.getAll);
referralsRouter.get('/:id', requirePermission('REFERRALS', 'read'), referralsController.getById);
referralsRouter.post('/', requirePermission('REFERRALS', 'create'), referralsController.create);
referralsRouter.put('/:id', requirePermission('REFERRALS', 'update'), referralsController.update);
referralsRouter.delete('/:id', requirePermission('REFERRALS', 'delete'), referralsController.delete);
