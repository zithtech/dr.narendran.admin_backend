import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Existing-patient onboarding. Previous visits are stored on the patient row
 * itself - there is no separate visits table.
 *
 *  - patients.is_existing_patient   flags patients created through this flow
 *  - patients.previous_visits       JSONB array, one object per past visit:
 *      { id, visit_date, doctor_name, department, diagnosis, symptoms,
 *        treatment_details, consultation_notes, created_by_id,
 *        created_by_name, created_at, updated_at }
 *  - patient_medical_documents.previous_visit_id
 *                                   the `id` of the visit (inside
 *                                   patients.previous_visits) a document was
 *                                   uploaded for
 *
 * Idempotent (IF NOT EXISTS), because this file was recorded as applied on
 * some databases while it was still empty.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE patients
      ADD COLUMN IF NOT EXISTS is_existing_patient BOOLEAN NOT NULL DEFAULT FALSE;

    ALTER TABLE patients
      ADD COLUMN IF NOT EXISTS previous_visits JSONB NOT NULL DEFAULT '[]'::jsonb;

    ALTER TABLE patient_medical_documents
      ADD COLUMN IF NOT EXISTS previous_visit_id UUID;

    CREATE INDEX IF NOT EXISTS idx_patient_medical_documents_previous_visit_id
      ON patient_medical_documents (previous_visit_id);
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP INDEX IF EXISTS idx_patient_medical_documents_previous_visit_id;
    ALTER TABLE patient_medical_documents DROP COLUMN IF EXISTS previous_visit_id;
    ALTER TABLE patients DROP COLUMN IF EXISTS previous_visits;
    ALTER TABLE patients DROP COLUMN IF EXISTS is_existing_patient;
  `);
}
