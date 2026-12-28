import type { Request, Response } from 'express';

import { ValidationError } from '@/http/errors.js';
import { extractRequestOrigin } from '@/utils/portalUrl.js';
import { labProfileSchema } from '../labs/labs.schema.js';
import { labPortalService } from './lab_portal.service.js';
import type { AuthenticatedLabRequest } from './lab_portal.types.js';

export const labPortalController = {
  /* ── Admin Management Endpoints (Called from Labs Management) ── */

  async createPortalAccount(req: Request, res: Response) {
    const labId = Array.isArray(req.params['id']) ? req.params['id'][0] : req.params['id'];
    const result = await labPortalService.createPortalAccount(labId as string, req.body, {
      requestOrigin: extractRequestOrigin(req),
    });
    res.status(201).json(result);
  },

  async getPortalAccount(req: Request, res: Response) {
    const labId = Array.isArray(req.params['id']) ? req.params['id'][0] : req.params['id'];
    const result = await labPortalService.getPortalAccountByLab(labId as string, {
      requestOrigin: extractRequestOrigin(req),
    });
    res.status(200).json(result);
  },

  async updatePortalAccount(req: Request, res: Response) {
    const labId = Array.isArray(req.params['id']) ? req.params['id'][0] : req.params['id'];
    const result = await labPortalService.updatePortalAccount(labId as string, req.body, {
      requestOrigin: extractRequestOrigin(req),
    });
    res.status(200).json(result);
  },

  async resetPortalPassword(req: Request, res: Response) {
    const labId = Array.isArray(req.params['id']) ? req.params['id'][0] : req.params['id'];
    const result = await labPortalService.resetPortalPassword(labId as string, req.body, {
      requestOrigin: extractRequestOrigin(req),
    });
    res.status(200).json(result);
  },

  async resendPortalInvite(req: Request, res: Response) {
    const labId = Array.isArray(req.params['id']) ? req.params['id'][0] : req.params['id'];
    const portalBaseUrl =
      typeof (req.body as Record<string, unknown> | undefined)?.['portalBaseUrl'] === 'string'
        ? ((req.body as Record<string, unknown>)['portalBaseUrl'] as string)
        : undefined;
    const result = await labPortalService.resendPortalInvite(labId as string, {
      requestOrigin: extractRequestOrigin(req),
      portalBaseUrl,
    });
    res.status(200).json(result);
  },

  /* ── Client Portal Auth Endpoints ────────────────────────── */

  async login(req: Request, res: Response) {
    const { username, password } = req.body;
    const result = await labPortalService.login(username, password);
    res.status(200).json(result);
  },

  async changePassword(req: AuthenticatedLabRequest, res: Response) {
    const userId = req.labUser!.userId;
    const result = await labPortalService.changePassword(userId, req.body);
    res.status(200).json(result);
  },

  /* ── Client Portal Lab Profile Endpoints ─────────────────── */

  async getProfile(req: AuthenticatedLabRequest, res: Response) {
    const labId = req.labUser!.labId;
    const profile = await labPortalService.getLabProfile(labId);
    res.status(200).json(profile);
  },

  async updateProfile(req: AuthenticatedLabRequest, res: Response) {
    const labId = req.labUser!.labId;
    const parsed = labProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(parsed.error.issues[0]?.message ?? 'Invalid laboratory profile.');
    }
    const updated = await labPortalService.updateLabProfile(labId, parsed.data);
    res.status(200).json(updated);
  },

  /* ── Client Portal Lab Services Endpoints ────────────────── */

  async getServices(req: AuthenticatedLabRequest, res: Response) {
    const labId = req.labUser!.labId;
    const services = await labPortalService.getLabServices(labId);
    res.status(200).json(services);
  },

  async addService(req: AuthenticatedLabRequest, res: Response) {
    const labId = req.labUser!.labId;
    const service = await labPortalService.addLabService(labId, req.body);
    res.status(201).json(service);
  },

  async updateService(req: AuthenticatedLabRequest, res: Response) {
    const labId = req.labUser!.labId;
    const serviceId = Array.isArray(req.params['serviceId'])
      ? req.params['serviceId'][0]
      : req.params['serviceId'];
    const updated = await labPortalService.updateLabService(labId, serviceId as string, req.body);
    res.status(200).json(updated);
  },

  async deleteService(req: AuthenticatedLabRequest, res: Response) {
    const labId = req.labUser!.labId;
    const serviceId = Array.isArray(req.params['serviceId'])
      ? req.params['serviceId'][0]
      : req.params['serviceId'];
    await labPortalService.deleteLabService(labId, serviceId as string);
    res.status(200).json({ success: true, message: 'Service deleted.' });
  },

  /* ── Client Portal Dashboard & Account ───────────────────── */

  async getDashboard(req: AuthenticatedLabRequest, res: Response) {
    const labId = req.labUser!.labId;
    const data = await labPortalService.getDashboardData(labId);
    res.status(200).json(data);
  },

  async getAccount(req: AuthenticatedLabRequest, res: Response) {
    const userId = req.labUser!.userId;
    const account = await labPortalService.getAccountInfo(userId);
    res.status(200).json(account);
  },

  /* ── Upcoming Prescribed Tests ───────────────────────────── */

  async getUpcomingTests(req: AuthenticatedLabRequest, res: Response) {
    const labId = req.labUser!.labId;
    const tests = await labPortalService.getUpcomingTests(labId);
    res.status(200).json(tests);
  },

  /* ── Patient Lab Test Reports Management ─────────────────── */

  async getPatientsWithTests(req: AuthenticatedLabRequest, res: Response) {
    const patients = await labPortalService.getPatientsWithTests(req.labUser!.labId);
    res.status(200).json(patients);
  },

  async searchPatients(req: AuthenticatedLabRequest, res: Response) {
    const query = typeof req.query['query'] === 'string' ? req.query['query'] : '';
    const results = await labPortalService.searchPatients(query);
    res.status(200).json(results);
  },

  async getPatientTestsAndReports(req: AuthenticatedLabRequest, res: Response) {
    const patientId = Array.isArray(req.params['patientId'])
      ? req.params['patientId'][0]
      : req.params['patientId'];
    const data = await labPortalService.getPatientTestsAndReports(patientId as string);
    res.status(200).json(data);
  },

  async uploadLabReport(req: AuthenticatedLabRequest, res: Response) {
    const labUserId = req.labUser!.userId;
    const patientId = Array.isArray(req.params['patientId'])
      ? req.params['patientId'][0]
      : req.params['patientId'];
    const { testName, prescriptionLabTestId, prescriptionId, patientPhone, patientName, reportDate, notes } = req.body;

    const report = await labPortalService.uploadLabReport({
      labUserId,
      patientId: patientId as string,
      prescriptionLabTestId: prescriptionLabTestId || null,
      prescriptionId: prescriptionId || null,
      patientPhone: patientPhone || null,
      patientName: patientName || null,
      testName,
      reportDate,
      notes,
      file: req.file,
    });
    res.status(201).json(report);
  },

  async deleteReport(req: AuthenticatedLabRequest, res: Response) {
    const labUserId = req.labUser!.userId;
    const reportId = Array.isArray(req.params['reportId'])
      ? req.params['reportId'][0]
      : req.params['reportId'];
    const result = await labPortalService.deleteLabReport(labUserId, reportId as string);
    res.status(200).json(result);
  },
};

