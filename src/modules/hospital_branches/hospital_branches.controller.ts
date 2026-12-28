import type { Request, Response } from 'express';

import { wardDeleteBlockedMessage } from '@/modules/rooms/wardAccess.js';
import {
  getParamId,
  handleControllerError,
  sendBadRequest,
  sendCreated,
  sendNotFound,
  sendPagedList,
  sendSuccess,
  wantsPagedList,
} from '@/shared/index.js';

import { branchListSpec } from './hospital_branches.list.js';
import { branchSchema } from './hospital_branches.schema.js';
import { hospitalBranchesService } from './hospital_branches.service.js';

export const HospitalBranchesController = {
  async getAll(req: Request, res: Response) {
    if (wantsPagedList(req)) {
      await sendPagedList(req, res, branchListSpec);
      return;
    }
    try {
      const hospitalId = (req.query['hospital_id'] as string) || (req.query['hospitalId'] as string);
      const branches = await hospitalBranchesService.getAllBranches(hospitalId);
      sendSuccess(res, branches);
    } catch (err: unknown) {
      handleControllerError(res, err, 'Failed to fetch branches');
    }
  },

  async create(req: Request, res: Response) {
    try {
      const data = branchSchema.parse(req.body);
      const cleanData = {
        ...data,
        address: data.address || null,
        address_line_1: data.address_line_1 || null,
        address_line_2: data.address_line_2 || null,
        city: data.city || null,
        state: data.state || null,
        pincode: data.pincode || null,
        phone: data.phone || null,
      };
      const branch = await hospitalBranchesService.createBranch(cleanData);
      sendCreated(res, branch);
    } catch (err: unknown) {
      handleControllerError(res, err, 'Failed to create branch');
    }
  },

  async update(req: Request, res: Response) {
    try {
      const id = getParamId(req, 'id');
      if (!id) {
        sendBadRequest(res, 'Invalid branch ID');
        return;
      }
      const data = branchSchema.parse(req.body);
      const cleanData = {
        ...data,
        address: data.address || null,
        address_line_1: data.address_line_1 || null,
        address_line_2: data.address_line_2 || null,
        city: data.city || null,
        state: data.state || null,
        pincode: data.pincode || null,
        phone: data.phone || null,
      };
      const branch = await hospitalBranchesService.updateBranch({
        id,
        ...cleanData,
      });
      if (!branch) {
        sendNotFound(res, 'Branch');
        return;
      }
      sendSuccess(res, branch);
    } catch (err: unknown) {
      handleControllerError(res, err, 'Failed to update branch');
    }
  },

  async delete(req: Request, res: Response) {
    try {
      const id = getParamId(req, 'id');
      if (!id) {
        sendBadRequest(res, 'Invalid branch ID');
        return;
      }
      const success = await hospitalBranchesService.deleteBranch(id);
      if (!success) {
        sendNotFound(res, 'Branch');
        return;
      }
      sendSuccess(res, { status: 'success', message: 'Branch deleted successfully', id });
    } catch (err: unknown) {
      const blocked = wardDeleteBlockedMessage(err);
      if (blocked) {
        res.status(409).json({ error: blocked, message: blocked });
        return;
      }
      handleControllerError(res, err, 'Failed to delete branch');
    }
  },
};
