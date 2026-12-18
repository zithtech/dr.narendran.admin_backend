import type { Request, Response } from 'express';
import type { ZodType } from 'zod';

import { ForbiddenError, UnauthorizedError, ValidationError } from '@/http/errors.js';

import {
  bookPatientAppointmentSchema,
  cancelPatientAppointmentSchema,
  getPatientDoctorSlotsQuerySchema,
  getPatientDoctorsQuerySchema,
  getPatientPrescriptionsQuerySchema,
  reschedulePatientAppointmentSchema,
} from './patient_portal.schema.js';
import { patientPortalService } from './patient_portal.service.js';
import { patientAdmissionsService } from './patientAdmissions.service.js';
import { updateOwnProfileSchema } from './patientOwnProfile.schema.js';
import { patientOwnProfileService } from './patientOwnProfile.service.js';

function parseOrValidationError<T>(schema: ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const first = result.error.issues[0];
    throw new ValidationError(first?.message || 'Invalid request data.');
  }
  return result.data;
}

function assertPatientUser(req: Request): NonNullable<Request['user']> {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required.');
  }
  const roleUpper = (req.user.rbacRole || req.user.role || '').trim().toUpperCase();
  if (req.user.role !== 'patient' && roleUpper !== 'PATIENT' && !roleUpper.includes('PATIENT')) {
    throw new ForbiddenError('Patient portal access requires a Patient account.');
  }
  return req.user;
}

export const patientPortalController = {
  async getMe(req: Request, res: Response): Promise<void> {
    const user = assertPatientUser(req);
    const profile = await patientPortalService.getPatientProfile(user.id);
    res.json({ status: 'success', data: profile });
  },

  async getOwnProfile(req: Request, res: Response): Promise<void> {
    const user = assertPatientUser(req);
    res.json({ status: 'success', data: await patientOwnProfileService.getOwnProfile(user.id) });
  },

  async updateOwnProfile(req: Request, res: Response): Promise<void> {
    const user = assertPatientUser(req);
    const input = parseOrValidationError(updateOwnProfileSchema, req.body);
    const data = await patientOwnProfileService.updateOwnProfile(user.id, input);
    res.json({ status: 'success', data });
  },

  async updateOwnPhoto(req: Request, res: Response): Promise<void> {
    const user = assertPatientUser(req);
    if (!req.file) {
      throw new ValidationError('No image file provided for upload.');
    }
    const data = await patientOwnProfileService.updatePhoto(user.id, req.file);
    res.json({ status: 'success', data });
  },

  async removeOwnPhoto(req: Request, res: Response): Promise<void> {
    const user = assertPatientUser(req);
    res.json({ status: 'success', data: await patientOwnProfileService.removePhoto(user.id) });
  },

  async getMyAdmissions(req: Request, res: Response): Promise<void> {
    const user = assertPatientUser(req);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ status: 'success', data: await patientAdmissionsService.getMyAdmissions(user.id) });
  },

  async listDoctors(req: Request, res: Response): Promise<void> {
    assertPatientUser(req);
    const filters = parseOrValidationError(getPatientDoctorsQuerySchema, req.query);
    const doctors = await patientPortalService.getActiveDoctors(filters);
    res.json({ status: 'success', data: doctors });
  },

  async getDoctorById(req: Request, res: Response): Promise<void> {
    assertPatientUser(req);
    const doctorId = String(req.params['doctorId'] ?? '');
    const data = await patientPortalService.getActiveDoctorById(doctorId);
    res.json({ status: 'success', data });
  },

  async getDoctorSlots(req: Request, res: Response): Promise<void> {
    assertPatientUser(req);
    const doctorId = String(req.params['doctorId'] ?? '');
    const query = parseOrValidationError(getPatientDoctorSlotsQuerySchema, req.query);
    const data = await patientPortalService.getDoctorSlots(doctorId, query);
    res.json({ status: 'success', data });
  },

  async bookAppointment(req: Request, res: Response): Promise<void> {
    const user = assertPatientUser(req);
    const body = parseOrValidationError(bookPatientAppointmentSchema, req.body);
    const appointment = await patientPortalService.bookAppointment(user.id, body);
    res.status(201).json({ status: 'success', data: appointment });
  },

  async getMyAppointments(req: Request, res: Response): Promise<void> {
    const user = assertPatientUser(req);
    const tabParam = req.query['tab'] === 'history' ? 'history' : 'upcoming';
    const appointments = await patientPortalService.getMyAppointments(user.id, tabParam);
    res.json({ status: 'success', data: appointments });
  },

  async cancelAppointment(req: Request, res: Response): Promise<void> {
    const user = assertPatientUser(req);
    const appointmentId = String(req.params['id'] ?? '');
    const body = parseOrValidationError(cancelPatientAppointmentSchema, req.body ?? {});
    const appointment = await patientPortalService.cancelAppointment(
      appointmentId,
      user.id,
      body.reason,
    );
    res.json({ status: 'success', data: appointment });
  },

  async rescheduleAppointment(req: Request, res: Response): Promise<void> {
    const user = assertPatientUser(req);
    const appointmentId = String(req.params['id'] ?? '');
    const body = parseOrValidationError(reschedulePatientAppointmentSchema, req.body ?? {});
    const appointment = await patientPortalService.rescheduleAppointment(
      appointmentId,
      user.id,
      body,
    );
    res.json({ status: 'success', data: appointment });
  },

  async getMyPrescriptions(req: Request, res: Response): Promise<void> {
    const user = assertPatientUser(req);
    const filters = parseOrValidationError(getPatientPrescriptionsQuerySchema, req.query);
    const prescriptions = await patientPortalService.getMyPrescriptions(user.id, filters);
    res.json({ status: 'success', data: prescriptions });
  },

  async getMyPrescriptionById(req: Request, res: Response): Promise<void> {
    const user = assertPatientUser(req);
    const prescriptionId = String(req.params['id'] ?? '');
    const prescription = await patientPortalService.getMyPrescriptionById(user.id, prescriptionId);
    res.json({ status: 'success', data: prescription });
  },

  async getMyMedicalRecords(req: Request, res: Response): Promise<void> {
    const user = assertPatientUser(req);
    const data = await patientPortalService.getMyMedicalRecords(user.id);
    res.json({ status: 'success', data });
  },

  async getMyMedicalRecordFile(req: Request, res: Response): Promise<void> {
    const user = assertPatientUser(req);
    const recordId = String(req.params['id'] ?? '');
    const docData = await patientPortalService.getMyMedicalRecordFile(user.id, recordId);
    const isDownload = req.query['download'] === 'true' || req.query['download'] === '1';

    res.setHeader('Content-Type', docData.mimeType || 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `${isDownload ? 'attachment' : 'inline'}; filename="${encodeURIComponent(docData.fileName)}"`,
    );
    res.setHeader('Cache-Control', 'private, no-store');

    // The service contract always returns a readable stream (see getMyMedicalRecordFile).
    docData.stream.on('error', (err) => {
      console.error('getMyMedicalRecordFile stream error:', err);
      if (!res.headersSent) {
        res.removeHeader('Content-Disposition');
        res.status(404).json({ error: 'File stream unavailable' });
      } else {
        res.destroy(err);
      }
    });
    docData.stream.pipe(res);
  },
};
