import { Router } from 'express';

import { uploadSingle } from '@/http/middleware/uploadSingle.js';
import { IMAGE_FILE_TYPES, LAB_REPORT_FILE_TYPES } from '@/modules/chat/fileValidation.js';

import { labPortalController } from './lab_portal.controller.js';
import { requireLabPortalAuth } from './lab_portal.middleware.js';
import { labPortalLogoController } from './lab_portal_logo.controller.js';

export const labPortalRouter: Router = Router();

const uploadFile = uploadSingle('file', {
  allowed: LAB_REPORT_FILE_TYPES,
  maxBytes: 15 * 1024 * 1024,
  utf8FileName: true,
});

const uploadLogo = uploadSingle('logo', {
  allowed: IMAGE_FILE_TYPES,
  maxBytes: 10 * 1024 * 1024,
});

// Public Authentication Endpoints
labPortalRouter.post('/auth/login', labPortalController.login);
// The logo of a lab's Client Portal, for its signed-out pages (a link only).
labPortalRouter.get('/branding/:labId', labPortalLogoController.getPublicLogo);

// Protected Lab Client Portal Endpoints
labPortalRouter.post('/auth/change-password', requireLabPortalAuth, labPortalController.changePassword);

labPortalRouter.get('/dashboard', requireLabPortalAuth, labPortalController.getDashboard);
labPortalRouter.get('/account', requireLabPortalAuth, labPortalController.getAccount);

labPortalRouter.get('/profile', requireLabPortalAuth, labPortalController.getProfile);
labPortalRouter.put('/profile', requireLabPortalAuth, labPortalController.updateProfile);

labPortalRouter.get('/services', requireLabPortalAuth, labPortalController.getServices);
labPortalRouter.post('/services', requireLabPortalAuth, labPortalController.addService);
labPortalRouter.put('/services/:serviceId', requireLabPortalAuth, labPortalController.updateService);
labPortalRouter.delete('/services/:serviceId', requireLabPortalAuth, labPortalController.deleteService);

// Upcoming Prescribed Tests for Authenticated Lab
labPortalRouter.get('/upcoming-tests', requireLabPortalAuth, labPortalController.getUpcomingTests);

// Patient Lab Reports Endpoints
labPortalRouter.get('/patients-with-tests', requireLabPortalAuth, labPortalController.getPatientsWithTests);
labPortalRouter.get('/patients/search', requireLabPortalAuth, labPortalController.searchPatients);
labPortalRouter.get('/patients/:patientId/tests-and-reports', requireLabPortalAuth, labPortalController.getPatientTestsAndReports);
labPortalRouter.post(
  '/patients/:patientId/reports',
  requireLabPortalAuth,
  uploadFile,
  labPortalController.uploadLabReport,
);
labPortalRouter.delete('/reports/:reportId', requireLabPortalAuth, labPortalController.deleteReport);

// The lab's own Client Portal logo (Administration → Settings). Always the
// signed-in lab's: the session is checked before the file is read.
labPortalRouter.get('/settings/logo', requireLabPortalAuth, labPortalLogoController.getLogo);
labPortalRouter.get('/settings/logo/file', requireLabPortalAuth, labPortalLogoController.getLogoFile);
labPortalRouter.post('/settings/logo', requireLabPortalAuth, uploadLogo, labPortalLogoController.uploadLogo);
labPortalRouter.delete('/settings/logo', requireLabPortalAuth, labPortalLogoController.deleteLogo);
labPortalRouter.put('/settings/logo/active', requireLabPortalAuth, labPortalLogoController.setActiveVersion);
labPortalRouter.delete('/settings/logo/cropped', requireLabPortalAuth, labPortalLogoController.deleteCropped);
