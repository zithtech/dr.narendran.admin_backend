import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Adopts the schema that ensurePatientColumns (patients.service.ts) used to
 * create at runtime.
 *
 * Already owned by earlier migrations and not repeated here:
 *   patient_id_seq, patients.patient_id, idx_patients_patient_id (1802700000000),
 *   occupation (1802500000000), address columns (1802000000000),
 *   referred_by / referral_id / referral_doctor_id (1802900000000).
 *
 * Added here: hospital_patient_settings, patient_code, legacy_patient_code,
 * the vitals columns, alliance_doctor_id, their indexes, the patient_code
 * backfill and the per-hospital settings seed.
 *
 * Note: the last runtime version of this DDL had a stray ';' in its ALTER
 * TABLE, so Postgres rejected the whole batch and it never ran. Databases
 * created before that typo have these objects; this migration is idempotent
 * either way.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS hospital_patient_settings (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      hospital_id UUID NOT NULL REFERENCES hospitals(id) ON DELETE CASCADE,
      prefix VARCHAR(3) NOT NULL DEFAULT 'PAT',
      next_sequence INTEGER NOT NULL DEFAULT 1,
      numeric_length INTEGER NOT NULL DEFAULT 6,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uq_hospital_patient_settings_hospital UNIQUE (hospital_id)
    );

    ALTER TABLE patients
      ADD COLUMN IF NOT EXISTS patient_code VARCHAR(50),
      ADD COLUMN IF NOT EXISTS legacy_patient_code VARCHAR(50),
      ADD COLUMN IF NOT EXISTS blood_pressure VARCHAR(50),
      ADD COLUMN IF NOT EXISTS blood_sugar VARCHAR(50),
      ADD COLUMN IF NOT EXISTS body_temperature VARCHAR(50),
      ADD COLUMN IF NOT EXISTS custom_vitals JSONB DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS alliance_doctor_id VARCHAR(100);

    CREATE INDEX IF NOT EXISTS idx_patients_legacy_patient_code ON patients(legacy_patient_code);

    UPDATE patients
       SET patient_code = patient_id
     WHERE patient_code IS NULL AND patient_id IS NOT NULL;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_patients_patient_code ON patients(patient_code);

    INSERT INTO hospital_patient_settings (hospital_id, prefix, next_sequence, numeric_length)
    SELECT h.id, 'PAT', 19, 6
    FROM hospitals h
    ON CONFLICT (hospital_id) DO NOTHING;
  `);
}

/** The patient_code backfill is not reversed: the column is dropped. */
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP INDEX IF EXISTS idx_patients_patient_code;
    DROP INDEX IF EXISTS idx_patients_legacy_patient_code;
    ALTER TABLE patients
      DROP COLUMN IF EXISTS alliance_doctor_id,
      DROP COLUMN IF EXISTS custom_vitals,
      DROP COLUMN IF EXISTS body_temperature,
      DROP COLUMN IF EXISTS blood_sugar,
      DROP COLUMN IF EXISTS blood_pressure,
      DROP COLUMN IF EXISTS legacy_patient_code,
      DROP COLUMN IF EXISTS patient_code;
    DROP TABLE IF EXISTS hospital_patient_settings;
  `);
}
