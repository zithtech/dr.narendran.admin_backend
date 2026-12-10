import { Router } from 'express';

import { uploadSingle } from '@/http/middleware/uploadSingle.js';
import { LAB_REPORT_FILE_TYPES } from '@/modules/chat/fileValidation.js';

import { labPortalController } from './lab_portal.controller.js';
import { requireLabPortalAuth } from './lab_portal.middleware.js';

export const labPortalRouter: Router = Router();

const uploadFile = uploadSingle('file', {
  allowed: LAB_REPORT_FILE_TYPES,
  maxBytes: 15 * 1024 * 1024,
  utf8FileName: true,
});

// Public Authentication Endpoints
labPortalRouter.post('/auth/login', labPortalController.login);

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
labPortalRouter.get('/patients/search', requireLabPortalAuth, labPortalController.searchPatients);
labPortalRouter.get('/patients/:patientId/tests-and-reports', requireLabPortalAuth, labPortalController.getPatientTestsAndReports);
labPortalRouter.post(
  '/patients/:patientId/reports',
  requireLabPortalAuth,
  uploadFile,
  labPortalController.uploadLabReport,
);
labPortalRouter.delete('/reports/:reportId', requireLabPortalAuth, labPortalController.deleteReport);

