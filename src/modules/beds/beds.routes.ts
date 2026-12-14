import { createApiRouter, requirePermission } from '@/shared/index.js';

import { bedsController } from './beds.controller.js';

export const bedsRouter = createApiRouter();

// The booking screen needs beds for its dropdown and counts.
const canReadBeds = requirePermission('BEDS', 'read', ['BED_BOOKINGS']);

bedsRouter.get('/', canReadBeds, bedsController.getAll);
bedsRouter.get('/:id', canReadBeds, bedsController.getById);
bedsRouter.post('/', requirePermission('BEDS', 'create'), bedsController.create);
bedsRouter.put('/:id', requirePermission('BEDS', 'update'), bedsController.update);
bedsRouter.delete('/:id', requirePermission('BEDS', 'delete'), bedsController.delete);
