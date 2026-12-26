import {pipeline} from 'node:stream/promises';

import type {Request, Response} from 'express';

import {UnauthorizedError, ValidationError} from '@/http/errors.js';

import type {AuthenticatedLabRequest} from './lab_portal.types.js';
import {
  isLabId,
  isLogoVersion,
  labPortalLogoService,
  type LogoVersion,
} from './lab_portal_logo.service.js';

/** The lab comes from the session only, never from the request. */
function sessionLabId(req: AuthenticatedLabRequest): string {
  const labId = req.labUser?.labId;
  if (!labId) throw new UnauthorizedError('Lab portal session required.');
  return labId;
}

/** 'original' (the default) or 'cropped'; anything else is refused. */
function versionFrom(value: unknown): LogoVersion {
  if (value === undefined || value === '') return 'original';
  if (!isLogoVersion(value))
    throw new ValidationError('Version must be original or cropped.');
  return value;
}

export const labPortalLogoController = {
  /** The signed-in lab's logo versions (Client Portal → Administration → Settings). */
  async getLogo(req: AuthenticatedLabRequest, res: Response) {
    res.status(200).json(await labPortalLogoService.getLogo(sessionLabId(req)));
  },

  /** A new original logo, or (version=cropped) a cropped version of the original. */
  async uploadLogo(req: AuthenticatedLabRequest, res: Response) {
    const labId = sessionLabId(req);
    const file = req.file;
    if (!file?.buffer) throw new ValidationError('No logo file provided.');
    const body = (req.body ?? {}) as {version?: unknown};
    const result = await labPortalLogoService.uploadLogo(
      labId,
      file.buffer,
      file.originalname || 'logo.png',
      file.mimetype || 'image/png',
      versionFrom(body.version),
    );
    res.status(200).json(result);
  },

  /** Makes the original or the cropped version active. */
  async setActiveVersion(req: AuthenticatedLabRequest, res: Response) {
    const labId = sessionLabId(req);
    const body = (req.body ?? {}) as {version?: unknown};
    if (!isLogoVersion(body.version)) {
      throw new ValidationError('Version must be original or cropped.');
    }
    res
      .status(200)
      .json(await labPortalLogoService.setActiveVersion(labId, body.version));
  },

  async deleteCropped(req: AuthenticatedLabRequest, res: Response) {
    res
      .status(200)
      .json(await labPortalLogoService.deleteCropped(sessionLabId(req)));
  },

  async deleteLogo(req: AuthenticatedLabRequest, res: Response) {
    res
      .status(200)
      .json(await labPortalLogoService.deleteLogo(sessionLabId(req)));
  },

  /** A version's image itself, for the crop tool. */
  async getLogoFile(req: AuthenticatedLabRequest, res: Response) {
    const labId = sessionLabId(req);
    const {stream, contentType} = await labPortalLogoService.getLogoFile(
      labId,
      versionFrom(req.query['version']),
    );
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    await pipeline(stream, res);
  },

  /**
   * Public: the active logo of the lab last signed in on this device, for the
   * signed-out Client Portal pages (login, forgot / reset password). A link only.
   */
  async getPublicLogo(req: Request, res: Response) {
    const labId = req.params['labId'];
    if (!isLabId(labId)) throw new ValidationError('Invalid lab.');
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(await labPortalLogoService.getPublicLogo(labId));
  },
};
