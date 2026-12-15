import { Router } from 'express';

import { requireAuth } from '@/http/middleware/authenticate.js';
import { uploadSingle } from '@/http/middleware/uploadSingle.js';
import { IMAGE_FILE_TYPES } from '@/modules/chat/fileValidation.js';

import * as controller from './upload.controller.js';

const uploadFile = uploadSingle('file', {
  allowed: IMAGE_FILE_TYPES,
  maxBytes: 10 * 1024 * 1024,
});

export const uploadRouter: Router = Router();

uploadRouter.post(
  '/image',
  requireAuth,
  uploadFile,
  controller.uploadImage
);
