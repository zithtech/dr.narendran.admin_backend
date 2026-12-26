import { Router } from 'express';

import { requirePermission } from '@/http/middleware/rbac.middleware.js';

import { clientPasswordResetController } from './client_password_reset.controller.js';
import { clientPortalsController } from './client_portals.controller.js';

export const clientPortalsRouter = Router();

// Client portal authentication & verification (Public)
clientPortalsRouter.post('/auth/login', clientPortalsController.clientLogin);
clientPortalsRouter.get('/verify-token/:token', clientPortalsController.verifyPortalToken);
// Client Portal forgot / reset password, separate from the Admin Portal's tenant/auth flow
clientPortalsRouter.post('/auth/forgot-password', clientPasswordResetController.forgotPassword);
clientPortalsRouter.get('/auth/verify-reset-token', clientPasswordResetController.verifyResetToken);
clientPortalsRouter.post('/auth/verify-reset-token', clientPasswordResetController.verifyResetToken);
clientPortalsRouter.post('/auth/reset-password', clientPasswordResetController.resetPassword);

// Client portal management
clientPortalsRouter.get('/', requirePermission('CLIENT_PORTALS', 'read'), clientPortalsController.getAll);
// Only the create flow lists labs that still lack a portal.
clientPortalsRouter.get('/available-labs', requirePermission('CLIENT_PORTALS', 'create'), clientPortalsController.getAvailableLabs);
clientPortalsRouter.post('/', requirePermission('CLIENT_PORTALS', 'create'), clientPortalsController.create);
clientPortalsRouter.post('/:id/reset-password', requirePermission('CLIENT_PORTALS', 'update'), clientPortalsController.resetPassword);
clientPortalsRouter.post('/:id/resend-invite', requirePermission('CLIENT_PORTALS', 'update'), clientPortalsController.resendInvite);
clientPortalsRouter.put('/:id', requirePermission('CLIENT_PORTALS', 'update'), clientPortalsController.update);
clientPortalsRouter.delete('/:id', requirePermission('CLIENT_PORTALS', 'delete'), clientPortalsController.delete);
