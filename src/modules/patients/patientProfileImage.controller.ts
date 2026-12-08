import type { NextFunction, Request, RequestHandler, Response } from 'express';
import multer from 'multer';

import { ValidationError } from '@/http/errors.js';

import {
  discardUnreferencedProfileImage,
  PATIENT_PROFILE_IMAGE_MAX_BYTES,
  uploadPatientProfileImage,
} from './patientProfileImage.service.js';

const multerUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: PATIENT_PROFILE_IMAGE_MAX_BYTES, files: 1 },
}).single('file');

/** Parses the single `file` field, turning multer's limit errors into 400s instead of 500s. */
export const parseProfileImage: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
  multerUpload(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError) {
      next(
        new ValidationError(
          err.code === 'LIMIT_FILE_SIZE'
            ? 'Image file size exceeds the 10MB limit.'
            : `Invalid image upload: ${err.message}`,
        ),
      );
      return;
    }
    next(err as Error | undefined);
  });
};

/** POST /patients/upload-image */
export async function uploadProfileImage(req: Request, res: Response): Promise<void> {
  const file = req.file;
  if (!file) {
    throw new ValidationError('No image file provided for upload.');
  }

  const result = await uploadPatientProfileImage({
    buffer: file.buffer,
    mimeType: file.mimetype,
    originalName: file.originalname,
  });

  res.status(200).json({
    status: 'success',
    data: {
      url: result.url,
      key: result.key,
      originalName: file.originalname,
      size: result.size,
      mimeType: result.mimeType,
    },
  });
}

/** DELETE /patients/upload-image  body: { key } - removes an upload that no patient references. */
export async function discardProfileImage(req: Request, res: Response): Promise<void> {
  const key = req.body?.key ?? req.query['key'];
  const result = await discardUnreferencedProfileImage(key);
  res.status(200).json({ status: 'success', data: result });
}
