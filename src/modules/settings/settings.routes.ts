import { Router } from 'express';

import { requireAuth } from '@/http/middleware/authenticate.js';
import { uploadSingle } from '@/http/middleware/uploadSingle.js';
import { IMAGE_FILE_TYPES } from '@/modules/chat/fileValidation.js';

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
settingsRouter.put('/profile', SettingsController.updateProfile);
settingsRouter.post('/logo', uploadLogo, SettingsController.uploadLogo);
settingsRouter.delete('/logo', SettingsController.deleteLogo);

