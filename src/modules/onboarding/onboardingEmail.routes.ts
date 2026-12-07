import { Router } from 'express';

import { requirePermission } from '@/http/middleware/rbac.middleware.js';

import { bulkSendHandlers, onboardingStatusHandlers } from './onboardingEmail.controller.js';

/**
 * Onboarding email status and manual sends for the admin tables. Viewing a
 * table's status needs read permission on that table's module; sending needs
 * update permission. Enforced here, not only in the UI.
 */
export const onboardingEmailRouter = Router();

const patients = onboardingStatusHandlers('patients');
const doctors = onboardingStatusHandlers('doctors');
const userAccounts = onboardingStatusHandlers('user_accounts');

onboardingEmailRouter.get('/patients', requirePermission('PATIENTS', 'read'), patients.list);
onboardingEmailRouter.post('/patients/:id/send', requirePermission('PATIENTS', 'update'), patients.send);
onboardingEmailRouter.post('/patients/:id/retry', requirePermission('PATIENTS', 'update'), patients.send);

onboardingEmailRouter.get('/doctors', requirePermission('DOCTORS', 'read'), doctors.list);
onboardingEmailRouter.post('/doctors/:id/send', requirePermission('DOCTORS', 'update'), doctors.send);
onboardingEmailRouter.post('/doctors/:id/retry', requirePermission('DOCTORS', 'update'), doctors.send);

onboardingEmailRouter.get('/user-accounts', requirePermission('USERS', 'read'), userAccounts.list);
onboardingEmailRouter.post('/user-accounts/:id/send', requirePermission('USERS', 'update'), userAccounts.send);
onboardingEmailRouter.post('/user-accounts/:id/retry', requirePermission('USERS', 'update'), userAccounts.send);

/* "Send All Pending Emails": needs update permission on at least one of the
   three tables; the run itself only covers the tables the caller can update. */
const anyUpdate = requirePermission('USERS', 'update', ['PATIENTS', 'DOCTORS']);
onboardingEmailRouter.get('/bulk-send/preview', anyUpdate, bulkSendHandlers.preview);
onboardingEmailRouter.post('/bulk-send', anyUpdate, bulkSendHandlers.start);
onboardingEmailRouter.get('/bulk-send/status', anyUpdate, bulkSendHandlers.status);
