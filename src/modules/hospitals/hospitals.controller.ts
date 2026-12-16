import type { Request, Response } from 'express';
import { z } from 'zod';

import { wardDeleteBlockedMessage } from '@/modules/rooms/wardAccess.js';
import {
  getParamId,
  handleControllerError,
  sendBadRequest,
  sendCreated,
  sendNotFound,
  sendSuccess,
} from '@/shared/index.js';

import { hospitalListQuerySchema, hospitalSchema, mapLinkQuerySchema } from './hospitals.schema.js';
import { hospitalsService } from './hospitals.service.js';
import { resolveShortMapLink } from './mapLink.js';

export const HospitalsController = {
  async getAll(req: Request, res: Response) {
    try {
      // With no list parameter the response stays the full array that every
      // hospital dropdown relies on. With any of them, the database returns one
      // filtered, sorted page plus metadata.
      if (Object.keys(hospitalListQuerySchema.shape).every(key => req.query[key] === undefined)) {
        sendSuccess(res, await hospitalsService.getAllHospitals());
        return;
      }
      const query = hospitalListQuerySchema.parse(req.query);
      const { hospitals, total, overall, facets } = await hospitalsService.listHospitals(query);
      sendSuccess(res, {
        data: hospitals,
        meta: {
          total,
          page: query.page,
          limit: query.limit,
          totalPages: Math.max(1, Math.ceil(total / query.limit)),
          // All hospitals, and per filter option, before any filter is applied.
          overall,
          facets,
        },
      });
    } catch (err: unknown) {
      handleControllerError(res, err, 'Failed to fetch hospitals');
    }
  },

  /** The full address behind a Google Maps short link; `url` is null when it leads nowhere. */
  async expandMapLink(req: Request, res: Response) {
    try {
      const { url } = mapLinkQuerySchema.parse(req.query);
      sendSuccess(res, { url: await resolveShortMapLink(url) });
    } catch (err: unknown) {
      handleControllerError(res, err, 'Failed to read the map link');
    }
  },

  async create(req: Request, res: Response) {
    try {
      const data = hospitalSchema.parse(req.body);
      const cleanData = {
        ...data,
        address: data.address || null,
        address_line_1: data.address_line_1 || null,
        address_line_2: data.address_line_2 || null,
        city: data.city || null,
        state: data.state || null,
        pincode: data.pincode || null,
        phone: data.phone || null,
        email: data.email || null,
        map_link: data.map_link === undefined ? undefined : data.map_link || null,
      };
      const hospital = await hospitalsService.createHospital(cleanData);
      sendCreated(res, hospital);
    } catch (err: unknown) {
      handleControllerError(res, err, 'Failed to create hospital');
    }
  },

  async update(req: Request, res: Response) {
    try {
      const id = getParamId(req, 'id');
      if (!id) {
        sendBadRequest(res, 'Invalid hospital ID');
        return;
      }
      const data = hospitalSchema.parse(req.body);
      const cleanData = {
        ...data,
        address: data.address || null,
        address_line_1: data.address_line_1 || null,
        address_line_2: data.address_line_2 || null,
        city: data.city || null,
        state: data.state || null,
        pincode: data.pincode || null,
        phone: data.phone || null,
        email: data.email || null,
        map_link: data.map_link === undefined ? undefined : data.map_link || null,
      };
      const hospital = await hospitalsService.updateHospital({
        id,
        ...cleanData,
      });
      if (!hospital) {
        sendNotFound(res, 'Hospital');
        return;
      }
      sendSuccess(res, hospital);
    } catch (err: unknown) {
      handleControllerError(res, err, 'Failed to update hospital');
    }
  },

  async delete(req: Request, res: Response) {
    try {
      const id = getParamId(req, 'id');
      if (!id) {
        sendBadRequest(res, 'Invalid hospital ID');
        return;
      }
      const success = await hospitalsService.deleteHospital(id);
      if (!success) {
        sendNotFound(res, 'Hospital');
        return;
      }
      sendSuccess(res, { status: 'success', message: 'Hospital deleted successfully', id });
    } catch (err: unknown) {
      const blocked = wardDeleteBlockedMessage(err);
      if (blocked) {
        res.status(409).json({ error: blocked, message: blocked });
        return;
      }
      handleControllerError(res, err, 'Failed to delete hospital');
    }
  },
};
