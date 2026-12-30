import { pipeline } from 'node:stream/promises';
import type { Request, Response } from 'express';
import { ValidationError } from '@/http/errors.js';
import { logger } from '@/lib/logger.js';
import {
  listMedicalRecordsQuerySchema,
  recordCountsQuerySchema,
  updateMedicalRecordBodySchema,
  uploadMedicalRecordBodySchema,
} from './medicalRecords.schema.js';
import { medicalRecordsService } from './medicalRecords.service.js';

export class MedicalRecordsController {
  async listRecords(req: Request, res: Response): Promise<void> {
    const query = listMedicalRecordsQuerySchema.parse(req.query);
    const result = await medicalRecordsService.listRecords(query);
    res.json(result);
  }

  /** GET /medical-records/counts: every figure of the page in one request. */
  async countRecords(req: Request, res: Response): Promise<void> {
    const days = recordCountsQuerySchema.parse(req.query);
    res.json(await medicalRecordsService.countRecords(days));
  }

  /**
   * After an upload, edit or delete from the list (it sends `with=list`, its view and the days
   * of its figures): the page it shows now and its figures, so it need not load them again.
   * Empty when not asked for or on failure: the list then loads them itself.
   */
  private async listAfterChange(req: Request) {
    if (req.query['with'] !== 'list') return {};
    try {
      const [list, counts] = await Promise.all([
        medicalRecordsService.listRecords(listMedicalRecordsQuerySchema.parse(req.query)),
        medicalRecordsService.countRecords(recordCountsQuerySchema.parse(req.query)),
      ]);
      return { list, counts };
    } catch (err: unknown) {
      logger.warn({ err }, 'Medical records list after a change could not be read');
      return {};
    }
  }

  async getRecordById(req: Request, res: Response): Promise<void> {
    const rawId = req.params['id'];
    const id = Array.isArray(rawId) ? rawId[0] : rawId;
    if (!id) {
      throw new ValidationError('Record ID is required');
    }
    const record = await medicalRecordsService.getRecordById(id);
    res.json(record);
  }

  async getPatientDossier(req: Request, res: Response): Promise<void> {
    const rawId = req.params['patientId'];
    const patientId = Array.isArray(rawId) ? rawId[0] : rawId;
    if (!patientId) {
      throw new ValidationError('Patient ID is required');
    }
    const dossier = await medicalRecordsService.getPatientDossier(patientId);
    res.json(dossier);
  }

  async uploadMedicalRecord(req: Request, res: Response): Promise<void> {
    if (!req.file) {
      throw new ValidationError('A file is required for upload');
    }

    const body = uploadMedicalRecordBodySchema.parse(req.body);
    const uploaderId = req.user?.id || '00000000-0000-0000-0000-000000000000';
    const uploaderRole = req.user?.role || 'admin';

    const record = await medicalRecordsService.uploadMedicalRecord({
      patientId: body.patientId,
      testName: body.testName,
      reportDate: body.reportDate,
      notes: body.notes,
      prescriptionLabTestId: body.prescriptionLabTestId,
      isExternal: body.isExternal,
      allowDuplicate: body.allowDuplicate,
      file: {
        buffer: req.file.buffer,
        originalname: req.file.originalname,
        mimetype: req.file.mimetype,
        size: req.file.size,
      },
      uploaderId,
      uploaderRole,
    });

    res.status(201).json({ ...record, ...(await this.listAfterChange(req)) });
  }

  async updateMedicalRecord(req: Request, res: Response): Promise<void> {
    const rawId = req.params['id'];
    const id = Array.isArray(rawId) ? rawId[0] : rawId;
    if (!id) {
      throw new ValidationError('Record ID is required');
    }
    const updates = updateMedicalRecordBodySchema.parse(req.body);
    const record = await medicalRecordsService.updateMedicalRecord(id, updates);
    res.json({ ...record, ...(await this.listAfterChange(req)) });
  }

  async deleteMedicalRecord(req: Request, res: Response): Promise<void> {
    const rawId = req.params['id'];
    const id = Array.isArray(rawId) ? rawId[0] : rawId;
    if (!id) {
      throw new ValidationError('Record ID is required');
    }
    await medicalRecordsService.deleteMedicalRecord(id);
    res.json({
      success: true,
      message: 'Medical record deleted successfully',
      ...(await this.listAfterChange(req)),
    });
  }

  async downloadRecord(req: Request, res: Response): Promise<void> {
    const rawId = req.params['id'];
    const id = Array.isArray(rawId) ? rawId[0] : rawId;
    if (!id) {
      throw new ValidationError('Record ID is required');
    }
    const result = await medicalRecordsService.getDownloadUrl(id);
    res.json(result);
  }

  async getPreviewUrl(req: Request, res: Response): Promise<void> {
    const rawId = req.params['id'];
    const id = Array.isArray(rawId) ? rawId[0] : rawId;
    if (!id) {
      throw new ValidationError('Record ID is required');
    }
    const result = await medicalRecordsService.getPreviewUrl(id);
    // The link itself grants access until it expires: never cache it.
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.json(result);
  }

  async viewRecord(req: Request, res: Response): Promise<void> {
    const rawId = req.params['id'];
    const id = Array.isArray(rawId) ? rawId[0] : rawId;
    if (!id) {
      throw new ValidationError('Record ID is required');
    }

    const docData = await medicalRecordsService.getRecordStream(id);
    const isDownload = req.query['download'] === 'true' || req.query['download'] === '1';

    const disposition = isDownload || !docData.inlineAllowed ? 'attachment' : 'inline';

    res.setHeader('Content-Type', docData.mimeType);
    res.setHeader('Content-Disposition', contentDisposition(disposition, docData.fileName));
    // Patient documents: never kept in shared caches or on disk by the browser.
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    try {
      await pipeline(docData.stream, res);
    } catch (err) {
      logger.warn({ recordId: id, cause: err instanceof Error ? err.message : String(err) }, '[MedicalRecordsController] Streaming failed');
      if (!res.headersSent) {
        res.removeHeader('Content-Disposition');
        res.status(502).json({ error: 'The document could not be streamed from storage. Please try again.' });
      } else {
        res.destroy();
      }
    }
  }
}

/** `inline; filename="ascii"; filename*=UTF-8''<percent-encoded>` (RFC 6266 / 5987), keeping the original name. */
export function contentDisposition(type: 'inline' | 'attachment', fileName: string): string {
  const name = fileName.replace(/[\r\n"\\]/g, '_') || 'document';
  const ascii = name.normalize('NFKD').replace(/[^\x20-\x7e]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export const medicalRecordsController = new MedicalRecordsController();
