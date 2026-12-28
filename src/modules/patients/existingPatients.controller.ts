import type { Request, Response } from 'express';

import { sendPagedList, wantsPagedList } from '@/shared/index.js';

import { existingPatientsService } from './existingPatients.service.js';
import { existingPatientListSpec } from './patients.list.js';

function getParam(param: string | string[] | undefined): string {
  if (Array.isArray(param)) return param[0] || '';
  return param || '';
}

export const ExistingPatientsController = {
  async list(req: Request, res: Response): Promise<void> {
    const search = (req.query['search'] as string) || undefined;
    const gender = (req.query['gender'] as string) || undefined;
    const bloodGroup = (req.query['blood_group'] as string) || undefined;
    const page = Number(req.query['page']) || 1;
    const limit = Number(req.query['limit']) || 20;
    const tenantId = (req as any).user?.tenant_id || undefined;

    if (wantsPagedList(req)) {
      await sendPagedList(req, res, existingPatientListSpec(tenantId ?? null));
      return;
    }

    const result = await existingPatientsService.listExistingPatients({
      search,
      gender,
      bloodGroup,
      page,
      limit,
      tenantId,
    });
    res.json(result);
  },

  async getById(req: Request, res: Response): Promise<void> {
    const id = getParam(req.params['id']);
    const result = await existingPatientsService.getExistingPatientById(id);
    res.json(result);
  },

  async create(req: Request, res: Response): Promise<void> {
    const user = (req as any).user;
    const result = await existingPatientsService.createExistingPatient(req.body, user);
    res.status(201).json(result);
  },

  async update(req: Request, res: Response): Promise<void> {
    const id = getParam(req.params['id']);
    const result = await existingPatientsService.updateExistingPatient(id, req.body);
    res.json(result);
  },

  async addVisit(req: Request, res: Response): Promise<void> {
    const patientId = getParam(req.params['patientId'] || req.params['id']);
    const user = (req as any).user;
    const result = await existingPatientsService.addPreviousVisit(patientId, req.body, user);
    res.status(201).json(result);
  },

  async updateVisit(req: Request, res: Response): Promise<void> {
    const patientId = getParam(req.params['patientId'] || req.params['id']);
    const visitId = getParam(req.params['visitId']);
    const result = await existingPatientsService.updatePreviousVisit(patientId, visitId, req.body);
    res.json(result);
  },

  async deleteVisit(req: Request, res: Response): Promise<void> {
    const patientId = getParam(req.params['patientId'] || req.params['id']);
    const visitId = getParam(req.params['visitId']);
    const success = await existingPatientsService.deletePreviousVisit(patientId, visitId);
    res.json({ success });
  },

  async getVisits(req: Request, res: Response): Promise<void> {
    const patientId = getParam(req.params['patientId'] || req.params['id']);
    const visits = await existingPatientsService.getPreviousVisits(patientId);
    res.json(visits);
  },
};

