import type { Request, Response } from 'express';
import { z } from 'zod';
import { NotFoundError, ValidationError } from '@/http/errors.js';
import { s3Service } from '@/modules/s3/s3.service.js';
import {
  createMedicalDocumentSchema,
  createPatientMedicalHistorySchema,
  updatePatientMedicalHistorySchema,
} from './patientMedicalHistory.schema.js';
import { patientMedicalHistoryService } from './patientMedicalHistory.service.js';

function getParam(val: string | string[] | undefined): string {
  if (Array.isArray(val)) return val[0] || '';
  return val || '';
}

export const PatientMedicalHistoryController = {
  async getHistories(req: Request, res: Response): Promise<void> {
    const patientId = getParam(req.params['patientId']);
    if (!patientId) {
      throw new ValidationError('Patient ID is required');
    }
    const histories = await patientMedicalHistoryService.getHistoriesByPatientId(patientId);
    res.json(histories);
  },

  async getLatest(req: Request, res: Response): Promise<void> {
    const patientId = getParam(req.params['patientId']);
    if (!patientId) {
      throw new ValidationError('Patient ID is required');
    }
    const latest = await patientMedicalHistoryService.getLatestHistory(patientId);
    res.json(latest);
  },

  async getById(req: Request, res: Response): Promise<void> {
    const historyId = getParam(req.params['historyId']);
    if (!historyId) {
      throw new ValidationError('History ID is required');
    }
    const history = await patientMedicalHistoryService.getHistoryById(historyId);
    res.json(history);
  },

  async create(req: Request, res: Response): Promise<void> {
    const patientId = getParam(req.params['patientId']);
    if (!patientId) {
      throw new ValidationError('Patient ID is required');
    }
    const validated = createPatientMedicalHistorySchema.parse(req.body);
    const result = await patientMedicalHistoryService.createHistory(
      patientId,
      validated,
      req.user as any,
    );
    res.status(201).json(result);
  },

  async update(req: Request, res: Response): Promise<void> {
    const historyId = getParam(req.params['historyId']);
    if (!historyId) {
      throw new ValidationError('History ID is required');
    }
    const validated = updatePatientMedicalHistorySchema.parse(req.body);
    const result = await patientMedicalHistoryService.updateHistory(
      historyId,
      validated,
      req.user as any,
    );
    res.json(result);
  },

  async delete(req: Request, res: Response): Promise<void> {
    const historyId = getParam(req.params['historyId']);
    if (!historyId) {
      throw new ValidationError('History ID is required');
    }
    const success = await patientMedicalHistoryService.deleteHistory(historyId);
    res.json({ success });
  },

  async getDocuments(req: Request, res: Response): Promise<void> {
    const patientId = getParam(req.params['patientId']);
    if (!patientId) {
      throw new ValidationError('Patient ID is required');
    }
    const documentType = req.query['type'] as string | undefined;
    const documents = await patientMedicalHistoryService.getDocumentsByPatientId(
      patientId,
      documentType,
    );
    res.json(documents);
  },

  async uploadDocument(req: Request, res: Response): Promise<void> {
    const patientId = getParam(req.params['patientId']);
    if (!patientId) {
      throw new ValidationError('Patient ID is required');
    }

    const file = req.file;
    const body = req.body || {};

    const documentType = body.document_type || 'Other Medical Document';
    const title = body.title || file?.originalname || 'Medical Document';
    const notes = body.notes || null;
    const medicalHistoryId = body.medical_history_id || null;
    const previousVisitId =
      typeof body.previous_visit_id === 'string' && body.previous_visit_id.trim() !== ''
        ? body.previous_visit_id.trim()
        : null;
    if (previousVisitId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(previousVisitId)) {
      throw new ValidationError('previous_visit_id must be a valid visit ID');
    }
    const documentDate = body.document_date || null;
    const fileUrl = body.file_url || null;

    if (!file && !fileUrl) {
      throw new ValidationError('Please provide a file or file URL to upload');
    }

    const document = await patientMedicalHistoryService.uploadAndCreateDocument(
      patientId,
      {
        file: file ?? undefined,
        document_type: documentType,
        title,
        notes,
        medical_history_id: medicalHistoryId,
        previous_visit_id: previousVisitId,
        document_date: documentDate,
        file_url: fileUrl,
      },
      req.user as any,
    );

    res.status(201).json(document);
  },

  async deleteDocument(req: Request, res: Response): Promise<void> {
    const documentId = getParam(req.params['documentId']);
    if (!documentId) {
      throw new ValidationError('Document ID is required');
    }
    const success = await patientMedicalHistoryService.deleteDocument(documentId);
    res.json({ success });
  },

  async downloadDocument(req: Request, res: Response): Promise<void> {
    const documentId = getParam(req.params['documentId']);
    if (!documentId) {
      throw new ValidationError('Document ID is required');
    }
    const doc = await patientMedicalHistoryService.getDocumentById(documentId);
    if (!doc) {
      throw new NotFoundError('Medical document not found');
    }

    let key = doc.storage_key;
    if (!key && doc.file_url) {
      if (doc.file_url.includes('.amazonaws.com/')) {
        const parts = doc.file_url.split('.amazonaws.com/');
        key = parts[1]?.split('?')[0] || null;
      } else if (doc.file_url.startsWith('http://') || doc.file_url.startsWith('https://')) {
        try {
          const parsed = new URL(doc.file_url);
          key = parsed.pathname.replace(/^\/+/, '');
        } catch {
          // ignore
        }
      } else {
        key = doc.file_url.replace(/^\/?(uploads\/)?/, '');
      }
    }

    if (key) {
      const cleanKey = decodeURIComponent(key).replace(/^\/+/, '');
      try {
        const { stream, contentType } = await s3Service.getObjectStream(cleanKey);
        const fileName = doc.file_name || doc.title || 'medical-document';
        res.setHeader('Content-Type', contentType || doc.file_type || 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fileName)}"`);
        res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');

        if (typeof (stream as any).pipe === 'function') {
          (stream as any).pipe(res);
          return;
        } else if (typeof (stream as any).transformToByteArray === 'function') {
          const bytes = await (stream as any).transformToByteArray();
          res.send(Buffer.from(bytes));
          return;
        } else {
          for await (const chunk of stream as any) {
            res.write(chunk);
          }
          res.end();
          return;
        }
      } catch (streamErr) {
        console.warn('[downloadDocument] getObjectStream failed, trying getReadUrl fallback:', streamErr);
        try {
          const readUrl = await s3Service.getReadUrl(cleanKey, 3600);
          res.redirect(readUrl);
          return;
        } catch (readErr) {
          console.warn('[downloadDocument] getReadUrl fallback failed:', readErr);
        }
      }
    }

    if (doc.file_url) {
      res.redirect(doc.file_url);
      return;
    }

    throw new NotFoundError('File content could not be found');
  },
};
