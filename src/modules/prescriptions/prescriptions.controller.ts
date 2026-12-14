import type { Request, Response } from "express";

import { ForbiddenError, ValidationError } from "@/http/errors.js";
import { toAppError } from "@/http/toAppError.js";

import { PrescriptionTemplatesService } from "../prescription_templates/prescription_templates.service.js";
import { prescriptionsService } from "./prescriptions.service.js";

/**
 * Body of a create / update rejected for a missing or invalid field. The admin
 * app shows `error` and uses `field` to highlight the input.
 */
function prescriptionErrorBody(err: ValidationError) {
  const field = (err.details as { field?: string } | undefined)?.field;
  return { error: err.message, details: err.message, ...(field ? { field } : {}) };
}

export const PrescriptionsController = {
  async getAll(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const patient_id = typeof req.query["patient_id"] === "string" ? req.query["patient_id"] : undefined;
      const appointment_id = typeof req.query["appointment_id"] === "string" ? req.query["appointment_id"] : undefined;
      const doctor_id = typeof req.query["doctor_id"] === "string" ? req.query["doctor_id"] : undefined;
      const status = req.query["status"] as string;
      const tab = req.query["tab"] as string;
      const search = req.query["search"] as string;
      const limit = req.query["limit"] ? parseInt(req.query["limit"] as string, 10) : undefined;
      const offset = req.query["offset"] ? parseInt(req.query["offset"] as string, 10) : undefined;

      // Only scope to user_id if explicitly requested in query, OR if the requester is a patient
      let effectivePatientId = patient_id;
      let effectiveUserId = typeof req.query["user_id"] === "string" ? req.query["user_id"] : undefined;

      const userRole = (user?.role || '').toLowerCase();
      if (userRole === 'patient') {
        effectiveUserId = String(user.id);
      }

      const prescriptions = await prescriptionsService.getPrescriptions({
        user_id: effectiveUserId,
        patient_id: effectivePatientId,
        appointment_id,
        doctor_id,
        status,
        tab,
        search,
        limit,
        offset,
      });
      res.json({ status: "success", data: prescriptions });
    } catch (err) {
      throw toAppError(err, "Failed to fetch prescriptions");
    }
  },

  async getHistory(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const userRole = (user?.role || '').toLowerCase();
      const user_id = userRole === 'patient' && user?.id ? String(user.id) : (typeof req.query["user_id"] === "string" ? req.query["user_id"] : undefined);
      const patient_id = typeof req.query["patient_id"] === "string" ? req.query["patient_id"] : undefined;
      const prescriptions = await prescriptionsService.getPrescriptions({ user_id, patient_id, tab: "history" });
      res.json({ status: "success", data: prescriptions });
    } catch (err) {
      throw toAppError(err, "Failed to fetch prescription history");
    }
  },

  async getByPatient(req: Request, res: Response) {
    try {
      const patientId = String(req.params["patientId"]);
      if (!patientId) {
        res.status(400).json({ error: "Patient ID is required" });
        return;
      }
      const prescriptions = await prescriptionsService.getPrescriptions({ patient_id: patientId });
      res.json({ status: "success", data: prescriptions });
    } catch (err) {
      throw toAppError(err, "Failed to fetch patient prescriptions");
    }
  },

  async getByAppointment(req: Request, res: Response) {
    try {
      const appointmentId = String(req.params["appointmentId"]);
      if (!appointmentId) {
        res.status(400).json({ error: "Appointment ID is required" });
        return;
      }
      const prescriptions = await prescriptionsService.getPrescriptions({ appointment_id: appointmentId });
      res.json({ status: "success", data: prescriptions });
    } catch (err) {
      throw toAppError(err, "Failed to fetch appointment prescriptions");
    }
  },

  async getById(req: Request, res: Response) {
    try {
      const id = String(req.params["id"]);
      if (!id) {
        res.status(400).json({ error: "Invalid prescription ID" });
        return;
      }
      const prescription = await prescriptionsService.getPrescriptionById(id);
      if (!prescription) {
        res.status(404).json({ error: "Prescription not found" });
        return;
      }

      const user = (req as any).user;
      if (user) {
        const isAuthorized = await prescriptionsService.canAccessPrescription(user.id, user.rbacRole || user.role, prescription);
        if (!isAuthorized) {
          throw new ForbiddenError("You do not have permission to view this prescription.");
        }
      }

      res.json({ status: "success", data: prescription });
    } catch (err) {
      throw toAppError(err, "Failed to fetch prescription details");
    }
  },

  async getMedicines(req: Request, res: Response) {
    try {
      const id = String(req.params["id"]);
      const prescription = await prescriptionsService.getPrescriptionById(id);
      if (!prescription) {
        res.status(404).json({ error: "Prescription not found" });
        return;
      }

      const user = (req as any).user;
      if (user) {
        const isAuthorized = await prescriptionsService.canAccessPrescription(user.id, user.rbacRole || user.role, prescription);
        if (!isAuthorized) {
          throw new ForbiddenError("You do not have permission to view this prescription.");
        }
      }

      const medicines = await prescriptionsService.getMedicinesByPrescriptionId(id);
      res.json({ status: "success", data: medicines });
    } catch (err) {
      throw toAppError(err, "Failed to fetch medicines");
    }
  },

  async create(req: Request, res: Response) {
    try {
      const actorUserId = (req as any).user?.id;
      const created = await prescriptionsService.createPrescription(req.body, actorUserId);
      res.status(201).json({ status: "success", data: created });
    } catch (err) {
      if (err instanceof ValidationError) {
        res.status(400).json(prescriptionErrorBody(err));
        return;
      }
      throw toAppError(err, "Failed to create prescription");
    }
  },

  async update(req: Request, res: Response) {
    try {
      const id = String(req.params["id"]);
      if (!id) {
        res.status(400).json({ error: "Invalid prescription ID" });
        return;
      }
      const updated = await prescriptionsService.updatePrescription(id, req.body);
      res.json({ status: "success", data: updated });
    } catch (err) {
      if (err instanceof ValidationError) {
        res.status(400).json(prescriptionErrorBody(err));
        return;
      }
      throw toAppError(err, "Failed to update prescription");
    }
  },

  async downloadPdf(req: Request, res: Response) {
    try {
      const id = String(req.params["id"]);
      if (!id) {
        res.status(400).json({ error: "Invalid prescription ID" });
        return;
      }
      const { pdfBuffer, filename } = await prescriptionsService.generatePrescriptionPdf(id);
      const disposition = req.query["inline"] === "true" ? "inline" : "attachment";
      const safeFilename = filename.replace(/["\r\n]/g, "");
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `${disposition}; filename="${safeFilename}"`);
      res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
      res.send(pdfBuffer);
    } catch (err) {
      throw toAppError(err, "Failed to generate prescription PDF");
    }
  },

  async downloadHtml(req: Request, res: Response) {
    try {
      const id = String(req.params["id"]);
      if (!id) {
        res.status(400).json({ error: "Invalid prescription ID" });
        return;
      }
      const html = await prescriptionsService.generatePrescriptionHtml(id);
      res.setHeader("Content-Type", "text/html");
      res.send(html);
    } catch (err) {
      throw toAppError(err, "Failed to generate prescription HTML");
    }
  },

  async renderHtmlToPdf(req: Request, res: Response) {
    try {
      const rawHtml = typeof req.body?.html === 'string' ? req.body.html : '';
      if (!rawHtml || !rawHtml.trim()) {
        res.status(400).json({ error: "HTML content is required to render PDF" });
        return;
      }
      const html = rawHtml.replace(/\bDr\.?\s+Dr\.?\s+/gi, 'Dr. ');
      const rawFilename = typeof req.body?.filename === 'string' && req.body.filename.trim()
        ? req.body.filename.trim()
        : 'clinical_dossier.pdf';
      const safeFilename = rawFilename.replace(/["\r\n]/g, "");

      const pdfBuffer = await PrescriptionTemplatesService.generatePdfBuffer(html);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`);
      res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
      res.send(pdfBuffer);
    } catch (err) {
      throw toAppError(err, "Failed to render PDF");
    }
  },
};
