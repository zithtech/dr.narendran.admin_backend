import type { Request, Response } from "express";

import { pool } from "@/db/pool.js";
import { ForbiddenError, UnauthorizedError, ValidationError } from "@/http/errors.js";
import { patientTimelinesService } from "@/modules/patient_timelines/patientTimelines.service.js";

import { prescriptionsService } from "./prescriptions.service.js";

/**
 * Body of a failed create / update. A missing or invalid required field puts
 * its message in `error`, which the admin app shows, and names the field;
 * other failures keep the generic message. `details` is the message as before.
 */
function prescriptionErrorBody(fallback: string, err: any) {
  if (err instanceof ValidationError) {
    const field = (err.details as { field?: string } | undefined)?.field;
    return { error: err.message, details: err.message, ...(field ? { field } : {}) };
  }
  return { error: fallback, details: err?.message };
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
    } catch (err: any) {
      res.status(500).json({ error: "Failed to fetch prescriptions", details: err.message });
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
    } catch (err: any) {
      res.status(500).json({ error: "Failed to fetch prescription history", details: err.message });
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
    } catch (err: any) {
      res.status(500).json({ error: "Failed to fetch patient prescriptions", details: err.message });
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
    } catch (err: any) {
      res.status(500).json({ error: "Failed to fetch appointment prescriptions", details: err.message });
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
    } catch (err: any) {
      if (err?.statusCode === 403) {
        res.status(403).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: "Failed to fetch prescription details", details: err.message });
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
    } catch (err: any) {
      if (err?.statusCode === 403) {
        res.status(403).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: "Failed to fetch medicines", details: err.message });
    }
  },

  async create(req: Request, res: Response) {
    try {
      const actorUserId = (req as any).user?.id;
      const created = await prescriptionsService.createPrescription(req.body, actorUserId);
      res.status(201).json({ status: "success", data: created });
    } catch (err: any) {
      res.status(400).json(prescriptionErrorBody("Failed to create prescription", err));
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
    } catch (err: any) {
      res.status(400).json(prescriptionErrorBody("Failed to update prescription", err));
    }
  },

  async downloadPdf(req: Request, res: Response) {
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
      if (!user) {
        throw new UnauthorizedError("Authentication required.");
      }
      const isAuthorized = await prescriptionsService.canAccessPrescription(user.id, user.rbacRole || user.role, prescription);
      if (!isAuthorized) {
        throw new ForbiddenError("You do not have permission to view this prescription.");
      }
      const { pdfBuffer, filename } = await prescriptionsService.generatePrescriptionPdf(id);
      const disposition = req.query["inline"] === "true" ? "inline" : "attachment";
      const safeFilename = filename.replace(/["\r\n]/g, "");
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `${disposition}; filename="${safeFilename}"`);
      res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
      res.send(pdfBuffer);
    } catch (err: any) {
      if (err?.statusCode === 401) {
        res.status(401).json({ error: err.message });
        return;
      }
      if (err?.statusCode === 403) {
        res.status(403).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: "Failed to generate prescription PDF", details: err.message });
    }
  },

  async downloadHtml(req: Request, res: Response) {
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
      if (!user) {
        throw new UnauthorizedError("Authentication required.");
      }
      const isAuthorized = await prescriptionsService.canAccessPrescription(user.id, user.rbacRole || user.role, prescription);
      if (!isAuthorized) {
        throw new ForbiddenError("You do not have permission to view this prescription.");
      }
      const html = await prescriptionsService.generatePrescriptionHtml(id);
      res.setHeader("Content-Type", "text/html");
      res.send(html);
    } catch (err: any) {
      if (err?.statusCode === 401) {
        res.status(401).json({ error: err.message });
        return;
      }
      if (err?.statusCode === 403) {
        res.status(403).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: "Failed to generate prescription HTML", details: err.message });
    }
  },

  async renderHtmlToPdf(req: Request, res: Response) {
    try {
      if (req.body?.html !== undefined) {
        res.status(400).json({
          error: "Raw HTML rendering is not permitted. Only server-managed templates may be rendered.",
        });
        return;
      }

      const prescriptionId = typeof req.body?.prescriptionId === "string" ? req.body.prescriptionId.trim() : "";
      const patientId = typeof req.body?.patientId === "string" ? req.body.patientId.trim() : "";
      const user = (req as any).user;

      if (prescriptionId) {
        const prescription = await prescriptionsService.getPrescriptionById(prescriptionId);
        if (!prescription) {
          res.status(404).json({ error: "Prescription not found" });
          return;
        }
        if (user) {
          const isAuthorized = await prescriptionsService.canAccessPrescription(
            user.id,
            user.rbacRole || user.role,
            prescription,
          );
          if (!isAuthorized) {
            throw new ForbiddenError("You do not have permission to view this prescription.");
          }
        }
        const { pdfBuffer, filename } = await prescriptionsService.generatePrescriptionPdf(prescriptionId);
        const rawFilename =
          typeof req.body?.filename === "string" && req.body.filename.trim()
            ? req.body.filename.trim()
            : filename;
        const safeFilename = rawFilename.replace(/["\r\n]/g, "");
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`);
        res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
        res.send(pdfBuffer);
        return;
      }

      if (patientId) {
        const userRole = String(user?.role || "").toLowerCase();
        if (userRole === "patient" && user?.id) {
          const ownership = await pool.query(
            `SELECT 1 FROM patients
              WHERE (id::text = $1 OR user_account_id::text = $1 OR user_id::text = $1)
                AND (id::text = $2 OR user_account_id::text = $2 OR user_id::text = $2)
              LIMIT 1`,
            [patientId, String(user.id)],
          );
          if (ownership.rows.length === 0) {
            throw new ForbiddenError("You do not have permission to export this patient dossier.");
          }
        }

        const pdfBuffer = await patientTimelinesService.getPatientHistoryPdf(patientId);
        const rawFilename =
          typeof req.body?.filename === "string" && req.body.filename.trim()
            ? req.body.filename.trim()
            : `Clinical_Dossier_${patientId.slice(0, 8)}.pdf`;
        const safeFilename = rawFilename.replace(/["\r\n]/g, "");
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`);
        res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
        res.send(pdfBuffer);
        return;
      }

      res.status(400).json({
        error: "A server template identifier (patientId or prescriptionId) is required.",
      });
    } catch (err: any) {
      if (err?.statusCode === 403) {
        res.status(403).json({ error: err.message });
        return;
      }
      if (err?.statusCode === 404) {
        res.status(404).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: "Failed to render PDF", details: err.message });
    }
  },
};
