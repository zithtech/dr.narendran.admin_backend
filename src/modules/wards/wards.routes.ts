import { createApiRouter, requirePermission } from '@/shared/index.js';

import { wardsController } from './wards.controller.js';

export const wardsRouter = createApiRouter();

// Wards are managed with the Room Management permission. The room, bed and
// admission screens need wards for their dropdowns.
const canReadWards = requirePermission('ROOMS', 'read', ['BEDS', 'BED_BOOKINGS']);

wardsRouter.get('/', canReadWards, wardsController.getAll);
wardsRouter.get('/:id', canReadWards, wardsController.getById);
wardsRouter.post('/', requirePermission('ROOMS', 'create'), wardsController.create);
wardsRouter.put('/:id', requirePermission('ROOMS', 'update'), wardsController.update);
wardsRouter.delete('/:id', requirePermission('ROOMS', 'delete'), wardsController.delete);
