import {Router} from 'express';

import {requireAuth, requireMediaAuth} from '@/http/middleware/authenticate.js';
import {requireAnyPermission, requirePermission} from '@/http/middleware/rbac.middleware.js';
import { uploadSingle } from '@/http/middleware/uploadSingle.js';
import { PATIENT_DOCUMENT_FILE_TYPES } from '@/modules/chat/fileValidation.js';
import {PatientReferralsController} from '@/modules/patient_referrals/patientReferrals.controller.js';
import {proxyImage} from '@/modules/proxy/proxy.controller.js';
import {linkableUserAccountsHandler} from '@/modules/user_accounts/userAccountLink.js';

import {ExistingPatientsController} from './existingPatients.controller.js';
import {MedicalTimelineController} from './medicalTimeline.controller.js';
import {PatientMedicalHistoryController} from './patientMedicalHistory.controller.js';
import {
  discardProfileImage,
  parseProfileImage,
  uploadProfileImage,
} from './patientProfileImage.controller.js';
import {PatientsController} from './patients.controller.js';

const uploadFile = uploadSingle('file', {
  allowed: PATIENT_DOCUMENT_FILE_TYPES,
  maxBytes: 10 * 1024 * 1024,
});

export const patientsRouter = Router();

// Patient profile images are stored in S3 only (see patientProfileImage.service.ts).
patientsRouter.post('/upload-image', requireAuth, parseProfileImage, uploadProfileImage);
patientsRouter.delete('/upload-image', requireAuth, discardProfileImage);
// Authenticated proxy for patient images
patientsRouter.get('/proxy-image', requireMediaAuth, proxyImage);

// Authenticated Patient Medical History, Timeline & Summary (Must be defined before /:id)
patientsRouter.get('/me/medical-history/pdf', requireAuth, MedicalTimelineController.downloadMedicalHistoryPdf);
patientsRouter.post('/me/medical-history/pdf', requireAuth, MedicalTimelineController.downloadMedicalHistoryPdf);
patientsRouter.get('/me/medical-timeline/pdf', requireAuth, MedicalTimelineController.downloadMedicalHistoryPdf);
patientsRouter.post('/me/medical-timeline/pdf', requireAuth, MedicalTimelineController.downloadMedicalHistoryPdf);
patientsRouter.get('/me/medical-summary/pdf', requireAuth, MedicalTimelineController.downloadSecondOpinionPdf);
patientsRouter.post('/me/medical-summary/pdf', requireAuth, MedicalTimelineController.downloadSecondOpinionPdf);
patientsRouter.get('/me/medical-history', requireAuth, MedicalTimelineController.getMedicalHistory);
patientsRouter.get('/me/medical-timeline', requireAuth, MedicalTimelineController.getMedicalTimeline);
patientsRouter.get('/me/medical-summary', requireAuth, MedicalTimelineController.getMedicalSummary);
patientsRouter.post('/me/medical-summary', requireAuth, MedicalTimelineController.getMedicalSummary);

// Patient Code Settings Endpoints (Must be defined before /:id)
patientsRouter.get(
  '/settings',
  requirePermission('PATIENTS', 'read', ['SETTINGS']),
  PatientsController.getSettings,
);
patientsRouter.put(
  '/settings',
  requirePermission('PATIENTS', 'update', ['SETTINGS']),
  PatientsController.updateSettings,
);

patientsRouter.get(
  '/',
  requirePermission('PATIENTS', 'read', ['APPOINTMENTS', 'TODAYS_SCHEDULE', 'PRESCRIPTIONS']),
  PatientsController.getAll,
);

// The Patient form's account picker: whoever may create or edit patients, without
// needing User Accounts access. Must be defined before /:id.
patientsRouter.get(
  '/linkable-accounts',
  requireAnyPermission([
    ['PATIENTS', 'create'],
    ['PATIENTS', 'update'],
  ]),
  linkableUserAccountsHandler('PATIENT', 'patients'),
);

// Patient Medical History Endpoints
patientsRouter.get(
  '/:patientId/medical-histories',
  requirePermission('PATIENTS', 'read', ['APPOINTMENTS', 'TODAYS_SCHEDULE', 'PRESCRIPTIONS']),
  PatientMedicalHistoryController.getHistories,
);
patientsRouter.get(
  '/:patientId/medical-histories/latest',
  requirePermission('PATIENTS', 'read', ['APPOINTMENTS', 'TODAYS_SCHEDULE', 'PRESCRIPTIONS']),
  PatientMedicalHistoryController.getLatest,
);
patientsRouter.get(
  '/:patientId/medical-histories/:historyId',
  requirePermission('PATIENTS', 'read', ['APPOINTMENTS', 'TODAYS_SCHEDULE', 'PRESCRIPTIONS']),
  PatientMedicalHistoryController.getById,
);
patientsRouter.post(
  '/:patientId/medical-histories',
  requirePermission('PATIENTS', 'create', ['PRESCRIPTIONS']),
  PatientMedicalHistoryController.create,
);
patientsRouter.put(
  '/:patientId/medical-histories/:historyId',
  requirePermission('PATIENTS', 'update', ['PRESCRIPTIONS']),
  PatientMedicalHistoryController.update,
);
patientsRouter.delete(
  '/:patientId/medical-histories/:historyId',
  requirePermission('PATIENTS', 'delete'),
  PatientMedicalHistoryController.delete,
);

// Onward referrals: the patient sent to another doctor or specialist (Step 6 of the patient workflow)
patientsRouter.get(
  '/:patientId/referral-targets',
  requirePermission('PATIENTS', 'read', ['PRESCRIPTIONS']),
  PatientReferralsController.targets,
);
patientsRouter.get(
  '/:patientId/referrals',
  requirePermission('PATIENTS', 'read', ['APPOINTMENTS', 'TODAYS_SCHEDULE', 'PRESCRIPTIONS']),
  PatientReferralsController.list,
);
patientsRouter.post(
  '/:patientId/referrals',
  requirePermission('PATIENTS', 'create', ['PRESCRIPTIONS']),
  PatientReferralsController.create,
);
patientsRouter.put(
  '/:patientId/referrals/:referralId',
  requirePermission('PATIENTS', 'update', ['PRESCRIPTIONS']),
  PatientReferralsController.update,
);
patientsRouter.delete(
  '/:patientId/referrals/:referralId',
  requirePermission('PATIENTS', 'delete'),
  PatientReferralsController.remove,
);

// Patient Medical Documents Endpoints
patientsRouter.get(
  '/:patientId/medical-documents',
  requirePermission('PATIENTS', 'read', ['APPOINTMENTS', 'TODAYS_SCHEDULE', 'PRESCRIPTIONS']),
  PatientMedicalHistoryController.getDocuments,
);
patientsRouter.post(
  '/:patientId/medical-documents',
  requirePermission('PATIENTS', 'create', ['PRESCRIPTIONS']),
  uploadFile,
  PatientMedicalHistoryController.uploadDocument,
);
patientsRouter.delete(
  '/:patientId/medical-documents/:documentId',
  requirePermission('PATIENTS', 'delete'),
  PatientMedicalHistoryController.deleteDocument,
);
patientsRouter.get(
  '/:patientId/medical-documents/:documentId/download',
  requirePermission('PATIENTS', 'read', ['APPOINTMENTS', 'TODAYS_SCHEDULE', 'PRESCRIPTIONS']),
  PatientMedicalHistoryController.downloadDocument,
);
patientsRouter.get(
  '/medical-documents/:documentId/download',
  requirePermission('PATIENTS', 'read', ['APPOINTMENTS', 'TODAYS_SCHEDULE', 'PRESCRIPTIONS']),
  PatientMedicalHistoryController.downloadDocument,
);

// Existing Patients Endpoints (Registered before /:id to avoid shadowing)
patientsRouter.get(
  '/existing',
  requirePermission('PATIENTS', 'read', ['APPOINTMENTS', 'TODAYS_SCHEDULE', 'PRESCRIPTIONS']),
  ExistingPatientsController.list,
);
patientsRouter.post(
  '/existing',
  requirePermission('PATIENTS', 'create', ['PRESCRIPTIONS']),
  ExistingPatientsController.create,
);
patientsRouter.get(
  '/existing/:id',
  requirePermission('PATIENTS', 'read', ['APPOINTMENTS', 'TODAYS_SCHEDULE', 'PRESCRIPTIONS']),
  ExistingPatientsController.getById,
);
patientsRouter.put(
  '/existing/:id',
  requirePermission('PATIENTS', 'update', ['PRESCRIPTIONS']),
  ExistingPatientsController.update,
);
patientsRouter.delete(
  '/existing/:id',
  requirePermission('PATIENTS', 'delete'),
  PatientsController.delete,
);

// Previous Visits Endpoints
patientsRouter.get(
  '/:patientId/previous-visits',
  requirePermission('PATIENTS', 'read', ['APPOINTMENTS', 'TODAYS_SCHEDULE', 'PRESCRIPTIONS']),
  ExistingPatientsController.getVisits,
);
patientsRouter.post(
  '/:patientId/previous-visits',
  requirePermission('PATIENTS', 'create', ['PRESCRIPTIONS']),
  ExistingPatientsController.addVisit,
);
patientsRouter.put(
  '/:patientId/previous-visits/:visitId',
  requirePermission('PATIENTS', 'update', ['PRESCRIPTIONS']),
  ExistingPatientsController.updateVisit,
);
patientsRouter.delete(
  '/:patientId/previous-visits/:visitId',
  requirePermission('PATIENTS', 'delete'),
  ExistingPatientsController.deleteVisit,
);

patientsRouter.get(
  '/check-phone',
  requirePermission('PATIENTS', 'read', ['APPOINTMENTS', 'TODAYS_SCHEDULE', 'PRESCRIPTIONS']),
  PatientsController.checkPhone,
);

patientsRouter.get(
  '/:id',
  requirePermission('PATIENTS', 'read', ['APPOINTMENTS', 'TODAYS_SCHEDULE', 'PRESCRIPTIONS']),
  PatientsController.getById,
);
patientsRouter.post('/', requirePermission('PATIENTS', 'create'), PatientsController.create);
patientsRouter.put('/:id', requirePermission('PATIENTS', 'update'), PatientsController.update);
patientsRouter.delete('/:id', requirePermission('PATIENTS', 'delete'), PatientsController.delete);
