import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Adopts the schema fix-up that ensurePreviousVisitsSchema used to apply at
 * runtime on every database.
 *
 * The previous_visits / is_existing_patient / previous_visit_id columns are
 * already guaranteed by 1803600000000 (repeated here, idempotently, for
 * databases where 1803200000000 was recorded before it had content).
 *
 * The extra step: drop every foreign key on
 * patient_medical_documents.previous_visit_id, whatever it is called. Visit ids
 * now live inside patients.previous_visits, so any such key rejects every
 * document linked to a visit. 1803600000000 only dropped the default-named key,
 * and only when patient_previous_visits still existed.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE patients
      ADD COLUMN IF NOT EXISTS is_existing_patient BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE patients
      ADD COLUMN IF NOT EXISTS previous_visits JSONB NOT NULL DEFAULT '[]'::jsonb;
    ALTER TABLE patient_medical_documents
      ADD COLUMN IF NOT EXISTS previous_visit_id UUID;

    DO $$
    DECLARE
      fk record;
    BEGIN
      FOR fk IN
        SELECT c.conname
          FROM pg_constraint c
          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
         WHERE c.contype = 'f'
           AND c.conrelid = to_regclass('patient_medical_documents')
           AND a.attname = 'previous_visit_id'
      LOOP
        EXECUTE format('ALTER TABLE patient_medical_documents DROP CONSTRAINT IF EXISTS %I', fk.conname);
      END LOOP;
    END $$;
  `);
}

export async function down(): Promise<void> {
  // Not reversed: the columns belong to 1803600000000, and the dropped keys
  // pointed at patient_previous_visits, which no longer exists.
}
