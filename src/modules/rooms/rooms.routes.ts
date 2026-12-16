import { createApiRouter, requirePermission } from '@/shared/index.js';

import { roomsController } from './rooms.controller.js';

export const roomsRouter = createApiRouter();

// The bed and booking screens need rooms, hospitals and branches for their dropdowns.
const canReadRooms = requirePermission('ROOMS', 'read', ['BEDS', 'BED_BOOKINGS']);

roomsRouter.get('/', canReadRooms, roomsController.getAll);
roomsRouter.get('/hospitals', canReadRooms, roomsController.getHospitals);
roomsRouter.get('/branches', canReadRooms, roomsController.getBranches);
roomsRouter.get('/:id', canReadRooms, roomsController.getById);
roomsRouter.post('/', requirePermission('ROOMS', 'create'), roomsController.create);
roomsRouter.put('/:id', requirePermission('ROOMS', 'update'), roomsController.update);
roomsRouter.delete('/:id', requirePermission('ROOMS', 'delete'), roomsController.delete);
