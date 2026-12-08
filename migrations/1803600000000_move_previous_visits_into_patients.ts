import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Moves previous visits onto the patient row and removes the separate
 * patient_previous_visits table.
 *
 * Some databases have that table (created by hand before 1803200000000 had
 * any content). On those, this migration:
 *   1. makes sure patients.previous_visits / is_existing_patient and
 *      patient_medical_documents.previous_visit_id exist (1803200000000 may
 *      already be recorded as applied there, so it will not run again);
 *   2. copies every visit into patients.previous_visits, keeping its id, so
 *      documents already linked through previous_visit_id stay linked;
 *   3. drops the documents -> visits foreign key and the table itself.
 * On a database without the table only step 1 runs.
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

    DO $$
    BEGIN
      IF to_regclass('public.patient_previous_visits') IS NOT NULL THEN
        UPDATE patients p
           SET previous_visits = p.previous_visits || v.visits,
               is_existing_patient = TRUE
          FROM (
            SELECT patient_id,
                   jsonb_agg(
                     jsonb_build_object(
                       'id', id,
                       'visit_date', to_char(visit_date, 'YYYY-MM-DD'),
                       'doctor_name', doctor_name,
                       'department', department,
                       'diagnosis', diagnosis,
                       'symptoms', symptoms,
                       'treatment_details', treatment_details,
                       'consultation_notes', consultation_notes,
                       'created_by_id', created_by_id,
                       'created_by_name', created_by_name,
                       'created_at', created_at,
                       'updated_at', updated_at
                     )
                     ORDER BY visit_date DESC, created_at DESC
                   ) AS visits
              FROM patient_previous_visits
             GROUP BY patient_id
          ) v
         WHERE p.id = v.patient_id;

        ALTER TABLE patient_medical_documents
          DROP CONSTRAINT IF EXISTS patient_medical_documents_previous_visit_id_fkey;

        DROP TABLE patient_previous_visits;
      END IF;
    END $$;
  `);
}

export async function down(): Promise<void> {
  // Not reversed: visits now live in patients.previous_visits, which
  // 1803200000000's down migration removes.
}
