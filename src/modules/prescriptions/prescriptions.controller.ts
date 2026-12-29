import type {Request, Response} from 'express';

import {pool} from '@/db/pool.js';
import {
  ForbiddenError,
  UnauthorizedError,
  ValidationError,
} from '@/http/errors.js';
import {toAppError} from '@/http/toAppError.js';
import {scopedDoctorId} from '@/modules/appointments/appointmentAccess.js';
import {patientPortalService} from '@/modules/patient_portal/patient_portal.service.js';
import {patientTimelinesService} from '@/modules/patient_timelines/patientTimelines.service.js';
import {
  pagedListQuerySchema,
  runPagedRowChange,
  sendPagedList,
  wantsPagedList,
} from '@/shared/index.js';

import {prescriptionListSpec} from './prescriptions.list.js';
import {prescriptionsService} from './prescriptions.service.js';

/**
 * Body of a create / update rejected for a missing or invalid field. The admin
 * app shows `error` and uses `field` to highlight the input.
 */
function prescriptionErrorBody(err: ValidationError) {
  const field = (err.details as {field?: string} | undefined)?.field;
  return {error: err.message, details: err.message, ...(field ? {field} : {})};
}

/**
 * For a patient login: the ids of every patient record its own account owns, taken
 * from the session. Patient ids a patient sends are never trusted. Null for staff.
 */
async function ownPatientIds(user: Request['user']): Promise<string[] | null> {
  if (user?.role.toLowerCase() !== 'patient') return null;
  return patientPortalService.resolveAllPatientIdentityIds(user.id);
}

/**
 * One prescription may be opened, listed with its medicines, or downloaded only by
 * staff allowed to see it or by the patient it belongs to. Whether the caller is a
 * patient comes from the account type (`user.role`), never from the RBAC role: a
 * patient account given a staff role in Roles & Permissions is still a patient and
 * still sees only its own prescriptions.
 */
async function assertCanViewPrescription(
  user: Request['user'],
  prescription: NonNullable<
    Awaited<ReturnType<typeof prescriptionsService.getPrescriptionById>>
  >,
): Promise<void> {
  if (!user) throw new UnauthorizedError('Authentication required.');
  const role =
    user.role.toLowerCase() === 'patient'
      ? 'patient'
      : user.rbacRole || user.role;
  if (
    !(await prescriptionsService.canAccessPrescription(
      user.id,
      role,
      prescription,
    ))
  ) {
    throw new ForbiddenError(
      'You do not have permission to view this prescription.',
    );
  }
}

const queryText = (req: Request, name: string): string | undefined =>
  typeof req.query[name] === 'string' ? req.query[name] : undefined;

/**
 * The Prescriptions table a staff member sees for `GET /prescriptions?paged=true`:
 * narrowed by the patient and appointment asked for, and to `doctorId`, the doctor
 * the caller may see (a doctor only ever sees their own).
 */
function staffListSpec(req: Request, doctorId: string | undefined) {
  return prescriptionListSpec({
    // A blank parameter narrows nothing, as in the unpaged list.
    doctorId: doctorId || null,
    patientId:
      queryText(req, 'patient_id')?.trim() || queryText(req, 'user_id')?.trim() || null,
    appointmentId: queryText(req, 'appointment_id')?.trim() || null,
  });
}

/**
 * After an edit from the Prescriptions table, what the table needs instead of loading
 * its page again: the prescription as its row shows it (null when it left the view)
 * and the view's figures. Null when no view was sent, for a patient, or on failure:
 * the table then loads its page itself.
 */
async function listAfterEdit(req: Request, id: string) {
  if (!wantsPagedList(req)) return null;
  try {
    const user = (req as any).user;
    if (await ownPatientIds(user)) return null;
    const requested = queryText(req, 'doctor_id');
    const doctorId = user ? await scopedDoctorId(user, requested) : requested;
    const change = await runPagedRowChange(
      staffListSpec(req, doctorId),
      pagedListQuerySchema.parse(req.query),
      id,
    );
    const [row = null] = change.row
      ? await prescriptionsService.completePrescriptions(pool, [change.row])
      : [];
    return {row, meta: change.meta};
  } catch {
    return null;
  }
}

export const PrescriptionsController = {
  async getAll(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const patient_id =
        typeof req.query['patient_id'] === 'string'
          ? req.query['patient_id']
          : undefined;
      const appointment_id =
        typeof req.query['appointment_id'] === 'string'
          ? req.query['appointment_id']
          : undefined;
      const requestedDoctorId =
        typeof req.query['doctor_id'] === 'string'
          ? req.query['doctor_id']
          : undefined;
      // A doctor only ever gets their own prescriptions, whatever doctor_id was sent.
      const doctor_id = user
        ? await scopedDoctorId(user, requestedDoctorId)
        : requestedDoctorId;
      const status = req.query['status'] as string;
      const tab = req.query['tab'] as string;
      const search = req.query['search'] as string;
      const limit = req.query['limit']
        ? parseInt(req.query['limit'] as string, 10)
        : undefined;
      const offset = req.query['offset']
        ? parseInt(req.query['offset'] as string, 10)
        : undefined;

      // Only scope to user_id if explicitly requested in query, OR if the requester is a patient
      let effectivePatientId = patient_id;
      let effectiveUserId =
        typeof req.query['user_id'] === 'string'
          ? req.query['user_id']
          : undefined;

      // A patient gets only their own records, whatever patient_id or user_id was sent.
      const ownIds = await ownPatientIds(user);
      if (ownIds) {
        if (ownIds.length === 0) {
          res.json({status: 'success', data: []});
          return;
        }
        effectivePatientId = undefined;
        effectiveUserId = undefined;
      }

      // Patients keep the list below, which finds all of their records.
      if (wantsPagedList(req) && !ownIds) {
        await sendPagedList(req, res, staffListSpec(req, doctor_id), (rows) =>
          prescriptionsService.completePrescriptions(pool, rows),
        );
        return;
      }

      const prescriptions = await prescriptionsService.getPrescriptions({
        user_id: effectiveUserId,
        patient_id: effectivePatientId,
        ...(ownIds ? {patient_ids: ownIds} : {}),
        appointment_id,
        doctor_id,
        status,
        tab,
        search,
        limit,
        offset,
      });
      res.json({status: 'success', data: prescriptions});
    } catch (err) {
      throw toAppError(err, 'Failed to fetch prescriptions');
    }
  },

  async getHistory(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const ownIds = await ownPatientIds(user);
      if (ownIds?.length === 0) {
        res.json({status: 'success', data: []});
        return;
      }
      // A patient gets only their own history, whatever patient_id or user_id was sent.
      const user_id = ownIds
        ? undefined
        : typeof req.query['user_id'] === 'string'
          ? req.query['user_id']
          : undefined;
      const patient_id = ownIds
        ? undefined
        : typeof req.query['patient_id'] === 'string'
          ? req.query['patient_id']
          : undefined;
      const doctor_id = user
        ? await scopedDoctorId(user, undefined)
        : undefined;
      const prescriptions = await prescriptionsService.getPrescriptions({
        user_id,
        patient_id,
        ...(ownIds ? {patient_ids: ownIds} : {}),
        doctor_id,
        tab: 'history',
      });
      res.json({status: 'success', data: prescriptions});
    } catch (err) {
      throw toAppError(err, 'Failed to fetch prescription history');
    }
  },

  async getByPatient(req: Request, res: Response) {
    try {
      const patientId = String(req.params['patientId']);
      if (!patientId) {
        res.status(400).json({error: 'Patient ID is required'});
        return;
      }
      const ownIds = await ownPatientIds((req as any).user);
      if (ownIds && !ownIds.includes(patientId)) {
        throw new ForbiddenError('You can only view your own prescriptions.');
      }
      const prescriptions = await prescriptionsService.getPrescriptions(
        ownIds ? {patient_ids: [patientId]} : {patient_id: patientId},
      );
      res.json({status: 'success', data: prescriptions});
    } catch (err) {
      throw toAppError(err, 'Failed to fetch patient prescriptions');
    }
  },

  async getByAppointment(req: Request, res: Response) {
    try {
      const appointmentId = String(req.params['appointmentId']);
      if (!appointmentId) {
        res.status(400).json({error: 'Appointment ID is required'});
        return;
      }
      // A patient sees the appointment's prescriptions only if they are their own.
      const ownIds = await ownPatientIds((req as any).user);
      if (ownIds?.length === 0) {
        res.json({status: 'success', data: []});
        return;
      }
      const prescriptions = await prescriptionsService.getPrescriptions({
        appointment_id: appointmentId,
        ...(ownIds ? {patient_ids: ownIds} : {}),
      });
      res.json({status: 'success', data: prescriptions});
    } catch (err) {
      throw toAppError(err, 'Failed to fetch appointment prescriptions');
    }
  },

  async getById(req: Request, res: Response) {
    try {
      const id = String(req.params['id']);
      if (!id) {
        res.status(400).json({error: 'Invalid prescription ID'});
        return;
      }
      const prescription = await prescriptionsService.getPrescriptionById(id);
      if (!prescription) {
        res.status(404).json({error: 'Prescription not found'});
        return;
      }

      await assertCanViewPrescription((req as any).user, prescription);

      res.json({status: 'success', data: prescription});
    } catch (err) {
      throw toAppError(err, 'Failed to fetch prescription details');
    }
  },

  async getMedicines(req: Request, res: Response) {
    try {
      const id = String(req.params['id']);
      const prescription = await prescriptionsService.getPrescriptionById(id);
      if (!prescription) {
        res.status(404).json({error: 'Prescription not found'});
        return;
      }

      await assertCanViewPrescription((req as any).user, prescription);

      const medicines =
        await prescriptionsService.getMedicinesByPrescriptionId(id);
      res.json({status: 'success', data: medicines});
    } catch (err) {
      throw toAppError(err, 'Failed to fetch medicines');
    }
  },

  async create(req: Request, res: Response) {
    try {
      const actorUserId = (req as any).user?.id;
      const created = await prescriptionsService.createPrescription(
        req.body,
        actorUserId,
      );
      res.status(201).json({status: 'success', data: created});
    } catch (err) {
      if (err instanceof ValidationError) {
        res.status(400).json(prescriptionErrorBody(err));
        return;
      }
      throw toAppError(err, 'Failed to create prescription');
    }
  },

  async update(req: Request, res: Response) {
    try {
      const id = String(req.params['id']);
      if (!id) {
        res.status(400).json({error: 'Invalid prescription ID'});
        return;
      }
      const updated = await prescriptionsService.updatePrescription(
        id,
        req.body,
      );
      const list = await listAfterEdit(req, id);
      res.json({status: 'success', data: updated, ...(list ? {list} : {})});
    } catch (err) {
      if (err instanceof ValidationError) {
        res.status(400).json(prescriptionErrorBody(err));
        return;
      }
      throw toAppError(err, 'Failed to update prescription');
    }
  },

  async downloadPdf(req: Request, res: Response) {
    try {
      const id = String(req.params['id']);
      if (!id) {
        res.status(400).json({error: 'Invalid prescription ID'});
        return;
      }
      const prescription = await prescriptionsService.getPrescriptionById(id);
      if (!prescription) {
        res.status(404).json({error: 'Prescription not found'});
        return;
      }
      await assertCanViewPrescription((req as any).user, prescription);
      const {pdfBuffer, filename} =
        await prescriptionsService.generatePrescriptionPdf(id);
      const disposition =
        req.query['inline'] === 'true' ? 'inline' : 'attachment';
      const safeFilename = filename.replace(/["\r\n]/g, '');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `${disposition}; filename="${safeFilename}"`,
      );
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
      res.send(pdfBuffer);
    } catch (err) {
      throw toAppError(err, 'Failed to generate prescription PDF');
    }
  },

  async downloadHtml(req: Request, res: Response) {
    try {
      const id = String(req.params['id']);
      if (!id) {
        res.status(400).json({error: 'Invalid prescription ID'});
        return;
      }
      const prescription = await prescriptionsService.getPrescriptionById(id);
      if (!prescription) {
        res.status(404).json({error: 'Prescription not found'});
        return;
      }
      await assertCanViewPrescription((req as any).user, prescription);
      const html = await prescriptionsService.generatePrescriptionHtml(id);
      res.setHeader('Content-Type', 'text/html');
      res.send(html);
    } catch (err) {
      throw toAppError(err, 'Failed to generate prescription HTML');
    }
  },

  async renderHtmlToPdf(req: Request, res: Response) {
    try {
      if (req.body?.html !== undefined) {
        res.status(400).json({
          error:
            'Raw HTML rendering is not permitted. Only server-managed templates may be rendered.',
        });
        return;
      }

      const prescriptionId =
        typeof req.body?.prescriptionId === 'string'
          ? req.body.prescriptionId.trim()
          : '';
      const patientId =
        typeof req.body?.patientId === 'string'
          ? req.body.patientId.trim()
          : '';
      const user = (req as any).user;

      if (prescriptionId) {
        const prescription =
          await prescriptionsService.getPrescriptionById(prescriptionId);
        if (!prescription) {
          res.status(404).json({error: 'Prescription not found'});
          return;
        }
        await assertCanViewPrescription(user, prescription);
        const {pdfBuffer, filename} =
          await prescriptionsService.generatePrescriptionPdf(prescriptionId);
        const rawFilename =
          typeof req.body?.filename === 'string' && req.body.filename.trim()
            ? req.body.filename.trim()
            : filename;
        const safeFilename = rawFilename.replace(/["\r\n]/g, '');
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${safeFilename}"`,
        );
        res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
        res.send(pdfBuffer);
        return;
      }

      if (patientId) {
        const userRole = String(user?.role || '').toLowerCase();
        if (userRole === 'patient' && user?.id) {
          const ownership = await pool.query(
            `SELECT 1 FROM patients
              WHERE (id::text = $1 OR user_account_id::text = $1 OR user_id::text = $1)
                AND (id::text = $2 OR user_account_id::text = $2 OR user_id::text = $2)
              LIMIT 1`,
            [patientId, String(user.id)],
          );
          if (ownership.rows.length === 0) {
            throw new ForbiddenError(
              'You do not have permission to export this patient dossier.',
            );
          }
        }

        const pdfBuffer =
          await patientTimelinesService.getPatientHistoryPdf(patientId);
        const rawFilename =
          typeof req.body?.filename === 'string' && req.body.filename.trim()
            ? req.body.filename.trim()
            : `Clinical_Dossier_${patientId.slice(0, 8)}.pdf`;
        const safeFilename = rawFilename.replace(/["\r\n]/g, '');
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${safeFilename}"`,
        );
        res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
        res.send(pdfBuffer);
        return;
      }

      res.status(400).json({
        error:
          'A server template identifier (patientId or prescriptionId) is required.',
      });
    } catch (err) {
      throw toAppError(err, 'Failed to render PDF');
    }
  },
};
