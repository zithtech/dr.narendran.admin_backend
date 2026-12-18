import { Router } from 'express';

import { requireAuth, requireRole } from '@/http/middleware/authenticate.js';
import { requireAnyPermission, requirePermission } from '@/http/middleware/rbac.middleware.js';
import { uploadSingle } from '@/http/middleware/uploadSingle.js';
import { IMAGE_FILE_TYPES } from '@/modules/chat/fileValidation.js';
import { uploadImage } from '@/modules/upload/upload.controller.js';
import { linkableUserAccountsHandler } from '@/modules/user_accounts/userAccountLink.js';

import { DoctorsController } from './doctors.controller.js';

const uploadFile = uploadSingle('file', {
  allowed: IMAGE_FILE_TYPES,
  maxBytes: 10 * 1024 * 1024,
});

export const doctorsRouter = Router();

doctorsRouter.post('/upload-image', requireAuth, uploadFile, uploadImage);

doctorsRouter.get('/me', requireAuth, DoctorsController.getMe);
doctorsRouter.put('/me', requireAuth, DoctorsController.updateMe);
doctorsRouter.post('/me/accept-terms', requireAuth, DoctorsController.acceptTerms);

// Doctor-Specific Locations (for logged-in Doctor)
doctorsRouter.get('/me/locations', requireAuth, DoctorsController.getLocations);
doctorsRouter.post('/me/locations', requireAuth, DoctorsController.createLocation);
doctorsRouter.put('/me/locations/:id', requireAuth, DoctorsController.updateLocation);
doctorsRouter.delete('/me/locations/:id', requireAuth, DoctorsController.deleteLocation);
doctorsRouter.put('/me/locations/:id/primary', requireAuth, DoctorsController.setPrimaryLocation);

// Admin Doctor Locations Management (Requires RBAC Permission for Location Management)
doctorsRouter.get('/:doctorId/locations/all', requireAuth, requirePermission('LOCATIONS', 'read'), DoctorsController.adminGetDoctorLocations);
doctorsRouter.post('/:doctorId/locations', requireAuth, requirePermission('LOCATIONS', 'create'), DoctorsController.adminCreateDoctorLocation);
doctorsRouter.put('/:doctorId/locations/:locationId', requireAuth, requirePermission('LOCATIONS', 'update'), DoctorsController.adminUpdateDoctorLocation);
doctorsRouter.delete('/:doctorId/locations/:locationId', requireAuth, requirePermission('LOCATIONS', 'delete'), DoctorsController.adminDeleteDoctorLocation);
doctorsRouter.put('/:doctorId/locations/:locationId/primary', requireAuth, requirePermission('LOCATIONS', 'update'), DoctorsController.adminSetPrimaryLocation);

// Doctor Code Settings Endpoints (Must be defined before /:id)
doctorsRouter.get(
  '/settings',
  requirePermission('DOCTORS', 'read', ['SETTINGS']),
  DoctorsController.getSettings,
);
doctorsRouter.put(
  '/settings',
  requirePermission('DOCTORS', 'update', ['SETTINGS']),
  DoctorsController.updateSettings,
);

// The Doctor form's account picker: whoever may create or edit doctors, without
// needing User Accounts access. Must be defined before /:id.
doctorsRouter.get(
  '/linkable-accounts',
  requireAnyPermission([
    ['DOCTORS', 'create'],
    ['DOCTORS', 'update'],
  ]),
  linkableUserAccountsHandler('DOCTOR', 'doctors'),
);

// Doctor Catalog & Management
doctorsRouter.get(
  '/',
  requirePermission('DOCTORS', 'read', ['AVAILABILITY', 'APPOINTMENTS', 'TODAYS_SCHEDULE', 'PRESCRIPTIONS', 'REVIEWS', 'PATIENTS', 'LOCATIONS', 'PATIENT_TIMELINES', 'MEDICAL_RECORDS']),
  DoctorsController.getAll,
);
doctorsRouter.get(
  '/:id/locations',
  requirePermission('LOCATIONS', 'read', ['DOCTORS', 'AVAILABILITY', 'APPOINTMENTS', 'TODAYS_SCHEDULE']),
  DoctorsController.getDoctorLocationsById,
);
doctorsRouter.get(
  '/:id',
  requirePermission('DOCTORS', 'read', ['AVAILABILITY', 'APPOINTMENTS', 'TODAYS_SCHEDULE', 'PRESCRIPTIONS', 'REVIEWS']),
  DoctorsController.getById,
);
doctorsRouter.post('/', requirePermission('DOCTORS', 'create'), DoctorsController.create);
doctorsRouter.put('/:id', requirePermission('DOCTORS', 'update'), DoctorsController.update);
doctorsRouter.delete('/:id', requirePermission('DOCTORS', 'delete'), DoctorsController.delete);
