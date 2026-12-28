import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Every new patient gets the code configured in Patient Settings, whoever inserts the row.
 *
 * The admin and the mobile backend share this database and both add patients in several places
 * (sign-up, profile, addresses, "new patient" appointments, existing patients). Only one of them
 * read hospital_patient_settings; the others got the column default PA_001, PA_002, …
 *
 * - A code the statement supplies itself is kept.
 * - A patient without a hospital follows the first hospital, as the web form does.
 * - Codes are unique over all hospitals, also where two of them have the same prefix.
 * - The counter is changed in the same transaction, so a failed registration uses up no number.
 *
 * Existing patients are not changed.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE OR REPLACE FUNCTION assign_patient_code() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    DECLARE
      v_hospital_id uuid := NEW.hospital_id;
      v_prefix text;
      v_length integer;
      v_number integer;
      v_code text := COALESCE(NULLIF(NEW.patient_code, ''), NULLIF(NEW.patient_id, ''));
    BEGIN
      IF v_code IS NOT NULL THEN
        NEW.patient_code := v_code;
        NEW.patient_id := COALESCE(NULLIF(NEW.patient_id, ''), v_code);
        RETURN NEW;
      END IF;

      -- One registration at a time, until its transaction ends.
      PERFORM pg_advisory_xact_lock(hashtext('patient_code'));

      -- "INSERT … ON CONFLICT (user_account_id) DO UPDATE" of a patient who is already there:
      -- the row is not inserted, so it must not use up a number.
      IF NEW.user_account_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM patients WHERE user_account_id = NEW.user_account_id
      ) THEN
        RETURN NEW;
      END IF;

      IF v_hospital_id IS NULL THEN
        SELECT id INTO v_hospital_id FROM hospitals ORDER BY created_at ASC LIMIT 1;
      END IF;

      IF v_hospital_id IS NOT NULL THEN
        INSERT INTO hospital_patient_settings (hospital_id, prefix, next_sequence, numeric_length)
        VALUES (v_hospital_id, 'PAT', 1, 6)
        ON CONFLICT (hospital_id) DO NOTHING;

        SELECT UPPER(prefix), numeric_length, next_sequence
          INTO v_prefix, v_length, v_number
          FROM hospital_patient_settings
         WHERE hospital_id = v_hospital_id
           FOR UPDATE;
      END IF;

      -- The defaults of Patient Settings, for a database without any hospital yet.
      v_prefix := COALESCE(NULLIF(v_prefix, ''), 'PAT');
      v_length := COALESCE(NULLIF(v_length, 0), 6);
      v_number := GREATEST(COALESCE(v_number, 1), 1);

      LOOP
        IF LENGTH(v_number::text) > v_length THEN
          RAISE EXCEPTION 'Patient code sequence exhausted for prefix %', v_prefix
            USING ERRCODE = 'program_limit_exceeded';
        END IF;
        v_code := v_prefix || LPAD(v_number::text, v_length, '0');
        EXIT WHEN NOT EXISTS (
          SELECT 1 FROM patients WHERE patient_code = v_code OR patient_id = v_code
        );
        v_number := v_number + 1;
      END LOOP;

      UPDATE hospital_patient_settings
         SET next_sequence = v_number + 1, updated_at = NOW()
       WHERE hospital_id = v_hospital_id;

      NEW.patient_code := v_code;
      NEW.patient_id := v_code;
      RETURN NEW;
    END;
    $fn$;

    -- The default would count as a supplied code.
    ALTER TABLE patients ALTER COLUMN patient_id DROP DEFAULT;

    DROP TRIGGER IF EXISTS assign_patient_code ON patients;
    CREATE TRIGGER assign_patient_code
      BEFORE INSERT ON patients
      FOR EACH ROW EXECUTE FUNCTION assign_patient_code();
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP TRIGGER IF EXISTS assign_patient_code ON patients;
    DROP FUNCTION IF EXISTS assign_patient_code();

    CREATE SEQUENCE IF NOT EXISTS patient_id_seq START WITH 1;
    ALTER TABLE patients
      ALTER COLUMN patient_id SET DEFAULT ('PA_' || LPAD(nextval('patient_id_seq')::TEXT, 3, '0'));
  `);
}
