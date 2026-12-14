import { Router } from 'express';

import { requireAuth } from '@/http/middleware/authenticate.js';
import { uploadSingle } from '@/http/middleware/uploadSingle.js';
import { IMAGE_FILE_TYPES } from '@/modules/chat/fileValidation.js';
import { requirePermission } from '@/http/middleware/rbac.middleware.js';

import { SettingsController } from './settings.controller.js';

const uploadLogo = uploadSingle('logo', {
  allowed: IMAGE_FILE_TYPES,
  maxBytes: 10 * 1024 * 1024,
});

export const settingsRouter = Router();

// Public branding endpoint (accessible on login page before auth)
settingsRouter.get('/public-branding', SettingsController.getPublicBranding);

// Require authenticated session for all remaining settings endpoints
settingsRouter.use(requireAuth);

settingsRouter.get('/', SettingsController.getSettings);
settingsRouter.get('/profile', SettingsController.getSettings);

// Hospital name and logo. Same modules the Settings page checks; the permission
// is checked before the uploaded file is read.
const canUpdateSettings = requirePermission('SETTINGS', 'update', ['USERS', 'ROLES']);
const canDeleteSettings = requirePermission('SETTINGS', 'delete', ['USERS', 'ROLES']);

settingsRouter.put('/profile', canUpdateSettings, SettingsController.updateProfile);
settingsRouter.post('/logo', canUpdateSettings, upload.single('logo'), SettingsController.uploadLogo);
settingsRouter.delete('/logo', canDeleteSettings, SettingsController.deleteLogo);

