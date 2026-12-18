import { Router } from 'express';
import { requireAuth } from '@/http/middleware/authenticate.js';
import { requirePermission } from '@/http/middleware/rbac.middleware.js';
import { AllianceCategoriesController } from './allianceCategories.controller.js';

export const allianceCategoriesRouter = Router();

allianceCategoriesRouter.use(requireAuth);

allianceCategoriesRouter.get(
  '/',
  requirePermission('ALLIANCE_DOCTORS', 'read'),
  AllianceCategoriesController.getAll,
);

allianceCategoriesRouter.get(
  '/:id',
  requirePermission('ALLIANCE_DOCTORS', 'read'),
  AllianceCategoriesController.getById,
);

allianceCategoriesRouter.post(
  '/',
  requirePermission('ALLIANCE_DOCTORS', 'create'),
  AllianceCategoriesController.create,
);

allianceCategoriesRouter.put(
  '/:id',
  requirePermission('ALLIANCE_DOCTORS', 'update'),
  AllianceCategoriesController.update,
);

allianceCategoriesRouter.patch(
  '/:id',
  requirePermission('ALLIANCE_DOCTORS', 'update'),
  AllianceCategoriesController.update,
);

allianceCategoriesRouter.delete(
  '/:id',
  requirePermission('ALLIANCE_DOCTORS', 'delete'),
  AllianceCategoriesController.delete,
);

