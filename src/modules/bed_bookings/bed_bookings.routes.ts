import { requireAnyPermission } from '@/http/middleware/rbac.middleware.js';
import { createApiRouter, requirePermission } from '@/shared/index.js';

import { bedBookingsController } from './bed_bookings.controller.js';

export const bedBookingsRouter = createApiRouter();

const canRead = requirePermission('BED_BOOKINGS', 'read');
const canCreate = requirePermission('BED_BOOKINGS', 'create');
const canUpdate = requirePermission('BED_BOOKINGS', 'update');
// Patients to pick from: for a new admission (create), and to correct the patient of one (update).
const canPickPatient = requireAnyPermission([
  ['BED_BOOKINGS', 'create'],
  ['BED_BOOKINGS', 'update'],
]);
// Cancelling takes a booking out of use, so like a delete it needs the Delete permission.
const canCancel = requirePermission('BED_BOOKINGS', 'delete');

bedBookingsRouter.get('/', canRead, bedBookingsController.getAll);
bedBookingsRouter.get('/patients', canPickPatient, bedBookingsController.getPatients);
bedBookingsRouter.get('/doctors', canRead, bedBookingsController.getDoctors);
// Nurses come from Staff Management, read here so Bed Booking needs no Staff permission.
bedBookingsRouter.get('/nurses', canRead, bedBookingsController.getNurses);
bedBookingsRouter.get('/:id', canRead, bedBookingsController.getById);
bedBookingsRouter.get('/:id/history', canRead, bedBookingsController.getHistory);
bedBookingsRouter.post('/', canCreate, bedBookingsController.create);
bedBookingsRouter.put('/:id', canUpdate, bedBookingsController.update);
bedBookingsRouter.post('/:id/admit', canUpdate, bedBookingsController.admit);
bedBookingsRouter.post('/:id/transfer', canUpdate, bedBookingsController.transfer);
bedBookingsRouter.post('/:id/discharge-request', canUpdate, bedBookingsController.requestDischarge);
bedBookingsRouter.delete(
  '/:id/discharge-request',
  canUpdate,
  bedBookingsController.withdrawDischargeRequest,
);
bedBookingsRouter.post('/:id/discharge', canUpdate, bedBookingsController.discharge);
bedBookingsRouter.post('/:id/cancel', canCancel, bedBookingsController.cancel);
bedBookingsRouter.post('/:id/cancel-admission', canCancel, bedBookingsController.cancelAdmission);
