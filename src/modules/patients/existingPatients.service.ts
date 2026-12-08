import { NotFoundError, ValidationError } from '@/http/errors.js';
import { existingPatientsRepository } from './existingPatients.repository.js';
import type {
  CreateExistingPatientInput,
  CreatePreviousVisitInput,
  ExistingPatientListingItem,
  ListExistingPatientsOptions,
  PatientPreviousVisit,
} from './existingPatients.types.js';
import type { PatientMedicalDocument } from './patientMedicalHistory.types.js';

export class ExistingPatientsService {
  async listExistingPatients(
    options: ListExistingPatientsOptions,
  ): Promise<{ items: ExistingPatientListingItem[]; total: number; page: number; limit: number; totalPages: number }> {
    const page = Math.max(1, Number(options.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 20));
    const result = await existingPatientsRepository.listExistingPatients({
      ...options,
      page,
      limit,
    });
    const totalPages = Math.ceil(result.total / limit) || 1;
    return {
      items: result.items,
      total: result.total,
      page,
      limit,
      totalPages,
    };
  }

  async getExistingPatientById(patientId: string): Promise<{
    patient: any;
    previous_visits: PatientPreviousVisit[];
    medical_documents: PatientMedicalDocument[];
  }> {
    if (!patientId) {
      throw new ValidationError('Patient ID is required');
    }
    const result = await existingPatientsRepository.getExistingPatientById(patientId);
    if (!result) {
      throw new NotFoundError('Existing patient not found');
    }
    return result;
  }

  async createExistingPatient(
    data: CreateExistingPatientInput,
    user?: { id?: string; email?: string; fullName?: string; tenant_id?: string },
  ): Promise<{
    patient: any;
    previous_visits: PatientPreviousVisit[];
  }> {
    if (!data.name || !data.name.trim()) {
      throw new ValidationError('Patient name is required');
    }
    return existingPatientsRepository.createExistingPatient(data, user);
  }

  async updateExistingPatient(
    patientId: string,
    data: Partial<CreateExistingPatientInput>,
  ): Promise<any> {
    if (!patientId) {
      throw new ValidationError('Patient ID is required');
    }
    // Optional fields may be cleared with null / ''. Name cannot be cleared.
    if (data.name !== undefined && (typeof data.name !== 'string' || !data.name.trim())) {
      throw new ValidationError('Patient name is required');
    }
    const existing = await existingPatientsRepository.getExistingPatientById(patientId);
    if (!existing) {
      throw new NotFoundError('Patient not found');
    }
    return existingPatientsRepository.updateExistingPatient(patientId, data);
  }

  async addPreviousVisit(
    patientId: string,
    visit: CreatePreviousVisitInput,
    user?: { id?: string; email?: string; fullName?: string; tenant_id?: string },
  ): Promise<PatientPreviousVisit> {
    if (!patientId) {
      throw new ValidationError('Patient ID is required');
    }
    if (!visit.visit_date) {
      throw new ValidationError('Previous visit date is required');
    }
    const created = await existingPatientsRepository.addPreviousVisit(patientId, visit, user);
    if (!created) {
      throw new NotFoundError('Patient not found');
    }
    return created;
  }

  async updatePreviousVisit(
    patientId: string,
    visitId: string,
    visit: Partial<CreatePreviousVisitInput>,
  ): Promise<PatientPreviousVisit> {
    if (!visitId) {
      throw new ValidationError('Visit ID is required');
    }
    const updated = await existingPatientsRepository.updatePreviousVisit(patientId, visitId, visit);
    if (!updated) {
      throw new NotFoundError('Previous visit record not found');
    }
    return updated;
  }

  async deletePreviousVisit(patientId: string, visitId: string): Promise<boolean> {
    if (!visitId) {
      throw new ValidationError('Visit ID is required');
    }
    const success = await existingPatientsRepository.deletePreviousVisit(patientId, visitId);
    if (!success) {
      throw new NotFoundError('Previous visit record not found');
    }
    return true;
  }

  async getPreviousVisits(patientId: string): Promise<PatientPreviousVisit[]> {
    if (!patientId) {
      throw new ValidationError('Patient ID is required');
    }
    return existingPatientsRepository.getPreviousVisits(patientId);
  }
}

export const existingPatientsService = new ExistingPatientsService();
