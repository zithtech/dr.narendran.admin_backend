import { Router } from 'express';

import { requireAuth } from '@/http/middleware/authenticate.js';
import { requirePermission } from '@/http/middleware/rbac.middleware.js';

import { patientPortalController } from './patient_portal.controller.js';

export const patientPortalRouter: Router = Router();

patientPortalRouter.use(requireAuth);

patientPortalRouter.get('/me', patientPortalController.getMe);

patientPortalRouter.get(
  '/doctors',
  requirePermission('DOCTORS', 'read', ['APPOINTMENTS']),
  patientPortalController.listDoctors,
);

patientPortalRouter.get(
  '/doctors/:doctorId',
  requirePermission('DOCTORS', 'read', ['APPOINTMENTS']),
  patientPortalController.getDoctorById,
);

patientPortalRouter.get(
  '/doctors/:doctorId/slots',
  requirePermission('AVAILABILITY', 'read', ['DOCTORS', 'APPOINTMENTS']),
  patientPortalController.getDoctorSlots,
);

patientPortalRouter.get(
  '/appointments',
  requirePermission('APPOINTMENTS', 'read'),
  patientPortalController.getMyAppointments,
);

patientPortalRouter.post(
  '/appointments',
  requirePermission('APPOINTMENTS', 'create'),
  patientPortalController.bookAppointment,
);

patientPortalRouter.post(
  '/appointments/:id/cancel',
  requirePermission('APPOINTMENTS', 'update'),
  patientPortalController.cancelAppointment,
);

patientPortalRouter.post(
  '/appointments/:id/reschedule',
  requirePermission('APPOINTMENTS', 'update'),
  patientPortalController.rescheduleAppointment,
);

patientPortalRouter.patch(
  '/appointments/:id/reschedule',
  requirePermission('APPOINTMENTS', 'update'),
  patientPortalController.rescheduleAppointment,
);

patientPortalRouter.get(
  '/prescriptions',
  requirePermission('PRESCRIPTIONS', 'read'),
  patientPortalController.getMyPrescriptions,
);

patientPortalRouter.get(
  '/prescriptions/:id',
  requirePermission('PRESCRIPTIONS', 'read'),
  patientPortalController.getMyPrescriptionById,
);

patientPortalRouter.get(
  '/medical-records',
  requirePermission('PRESCRIPTIONS', 'read'),
  patientPortalController.getMyMedicalRecords,
);

patientPortalRouter.get(
  '/medical-records/:id/file',
  requirePermission('PRESCRIPTIONS', 'read'),
  patientPortalController.getMyMedicalRecordFile,
);
