import type { PatientMedicalDocument } from './patientMedicalHistory.types.js';

export interface PatientPreviousVisit {
  id: string;
  patient_id: string;
  tenant_id?: string;
  visit_date: string;
  doctor_name: string | null;
  department: string | null;
  diagnosis: string | null;
  symptoms: string | null;
  treatment_details: string | null;
  consultation_notes: string | null;
  created_by_id?: string | null;
  created_by_name?: string | null;
  created_at: string;
  updated_at: string;
  documents?: PatientMedicalDocument[];
}

export interface ListExistingPatientsOptions {
  search?: string | undefined;
  gender?: string | undefined;
  bloodGroup?: string | undefined;
  page?: number | undefined;
  limit?: number | undefined;
  tenantId?: string | undefined;
}

export interface ExistingPatientListingItem {
  id: string;
  patient_id: string;
  name: string;
  phone: string | null;
  email: string | null;
  date_of_birth: string | null;
  gender: string | null;
  blood_group: string | null;
  address: string | null;
  address_line_1: string | null;
  address_line_2: string | null;
  city: string | null;
  state: string | null;
  pincode: string | null;
  /** Where the patient is registered, e.g. to book a bed for them. */
  hospital_id: string | null;
  branch_id: string | null;
  total_previous_visits: number;
  last_visit_date: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface CreatePreviousVisitInput {
  visit_date: string;
  doctor_name?: string | null;
  department?: string | null;
  diagnosis?: string | null;
  symptoms?: string | null;
  treatment_details?: string | null;
  consultation_notes?: string | null;
}

export interface CreateExistingPatientInput {
  name: string;
  phone?: string | null;
  email?: string | null;
  date_of_birth?: string | null;
  gender?: string | null;
  blood_group?: string | null;
  address?: string | null;
  address_line_1?: string | null;
  address_line_2?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  hospital_id?: string | null;
  branch_id?: string | null;
  status?: string;
  previous_visits?: CreatePreviousVisitInput[];
}
