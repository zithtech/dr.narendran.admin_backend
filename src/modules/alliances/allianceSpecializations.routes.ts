import { Router } from 'express';
import { requireAuth } from '@/http/middleware/authenticate.js';
import { requirePermission } from '@/http/middleware/rbac.middleware.js';
import { AllianceSpecializationsController } from './allianceSpecializations.controller.js';

export const allianceSpecializationsRouter = Router();

allianceSpecializationsRouter.use(requireAuth);

allianceSpecializationsRouter.get(
  '/',
  requirePermission('ALLIANCE_DOCTORS', 'read'),
  AllianceSpecializationsController.getAll,
);

allianceSpecializationsRouter.get(
  '/:id',
  requirePermission('ALLIANCE_DOCTORS', 'read'),
  AllianceSpecializationsController.getById,
);

allianceSpecializationsRouter.post(
  '/',
  requirePermission('ALLIANCE_DOCTORS', 'create'),
  AllianceSpecializationsController.create,
);

allianceSpecializationsRouter.put(
  '/:id',
  requirePermission('ALLIANCE_DOCTORS', 'update'),
  AllianceSpecializationsController.update,
);

allianceSpecializationsRouter.patch(
  '/:id',
  requirePermission('ALLIANCE_DOCTORS', 'update'),
  AllianceSpecializationsController.update,
);

allianceSpecializationsRouter.delete(
  '/:id',
  requirePermission('ALLIANCE_DOCTORS', 'delete'),
  AllianceSpecializationsController.delete,
);

