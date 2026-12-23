import type { Request, Response } from 'express';

import { toAppError } from '@/http/toAppError.js';
import { IMAGE_FILE_TYPES, validateFileContent } from '@/modules/chat/fileValidation.js';

import { settingsService } from './settings.service.js';

export class SettingsController {
  static async getPublicBranding(_req: Request, res: Response): Promise<void> {
    try {
      const branding = await settingsService.getPublicBranding();
      res.status(200).json(branding);
    } catch (err: any) {
      console.error('[SettingsController.getPublicBranding] Error:', err);
      res.status(500).json({ error: 'Failed to retrieve public branding' });
    }
  }

  static async getSettings(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user?.id;
      const settings = await settingsService.getSettings(userId);
      res.status(200).json(settings);
    } catch (err: any) {
      console.error('[SettingsController.getSettings] Error:', err);
      res.status(500).json({ error: 'Failed to retrieve settings' });
    }
  }

  static async updateProfile(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user?.id;
      const { firstName, lastName, logoUrl } = req.body;

      if (typeof firstName !== 'string' && typeof lastName !== 'string') {
        res.status(400).json({ error: 'First name or last name is required.' });
        return;
      }

      const result = await settingsService.updateProfile(userId, {
        firstName: firstName || '',
        lastName: lastName || '',
        logoUrl: typeof logoUrl === 'string' ? logoUrl : undefined,
      });

      res.status(200).json(result);
    } catch (err: any) {
      console.error('[SettingsController.updateProfile] Error:', err);
      res.status(500).json({ error: 'Failed to update profile' });
    }
  }

  static async deleteLogo(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user?.id;
      const result = await settingsService.deleteLogo(userId);
      res.status(200).json(result);
    } catch (err: any) {
      console.error('[SettingsController.deleteLogo] Error:', err);
      res.status(500).json({ error: 'Failed to reset logo' });
    }
  }

  static async uploadLogo(req: Request, res: Response): Promise<void> {
    try {
      const upload = readUploadedLogo(req);
      if (!upload) {
        res.status(400).json({ error: 'No logo file or base64 image data provided.' });
        return;
      }
      const result = await settingsService.uploadLogo(
        req.user?.id,
        upload.buffer,
        upload.fileName,
        upload.mimeType,
      );
      res.status(200).json(result);
    } catch (err) {
      throw toAppError(err, 'Failed to upload logo');
    }
  }

}

/**
 * The logo image sent with an upload: a multipart file (already checked by the
 * uploadSingle middleware) or a JSON base64 image, checked here. null if neither.
 */
function readUploadedLogo(
  req: Request,
): { buffer: Buffer; fileName: string; mimeType: string } | null {
  if (req.file?.buffer) {
    return {
      buffer: req.file.buffer,
      fileName: req.file.originalname || 'logo.png',
      mimeType: req.file.mimetype || 'image/png',
    };
  }

  const { logoBase64, fileName, mimeType } = req.body || {};
  if (typeof logoBase64 !== 'string' || logoBase64.trim().length === 0) return null;

  const matches = /^data:([A-Za-z+/-]+);base64,(.+)$/.exec(logoBase64);
  let buffer: Buffer;
  let detectedMime = mimeType || 'image/png';
  if (matches?.[2]) {
    detectedMime = matches[1] || detectedMime;
    buffer = Buffer.from(matches[2], 'base64');
  } else {
    buffer = Buffer.from(logoBase64, 'base64');
  }
  const checked = validateFileContent(buffer, fileName || 'logo', detectedMime, {
    allowed: IMAGE_FILE_TYPES,
  });
  return { buffer, fileName: checked.fileName, mimeType: checked.mimeType };
}
