import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Adopts the doctor_blocked_dates fixes that
 * DoctorAvailabilityService.ensureBlockedDatesTable()
 * (src/modules/doctor_availability/doctor_availability.service.ts) used to run
 * before every blocked-date query.
 *
 * 1789430400003 creates the legacy table (start_date / end_date, doctor_id ->
 * users), and 1790401179057 skips its own CREATE because the table exists, so
 * without this a migrated database lacks the per-day columns the code uses.
 * This:
 *   - creates the table if neither migration did;
 *   - adds blocked_date / start_time / end_time / reason / timestamps;
 *   - makes the legacy start_date / end_date nullable and copies start_date
 *     into blocked_date;
 *   - drops every foreign key on the table (doctor_id holds doctors.id, which a
 *     users(id) reference rejects).
 *
 * Idempotent: databases that already ran the runtime code are unchanged.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS doctor_blocked_dates (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      doctor_id UUID NOT NULL,
      blocked_date DATE,
      start_time TIME NOT NULL DEFAULT '00:00:00',
      end_time TIME NOT NULL DEFAULT '23:59:59',
      reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    ALTER TABLE doctor_blocked_dates ADD COLUMN IF NOT EXISTS blocked_date DATE;
    ALTER TABLE doctor_blocked_dates ADD COLUMN IF NOT EXISTS start_time TIME NOT NULL DEFAULT '00:00:00';
    ALTER TABLE doctor_blocked_dates ADD COLUMN IF NOT EXISTS end_time TIME NOT NULL DEFAULT '23:59:59';
    ALTER TABLE doctor_blocked_dates ADD COLUMN IF NOT EXISTS reason TEXT;
    ALTER TABLE doctor_blocked_dates ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
    ALTER TABLE doctor_blocked_dates ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name = 'doctor_blocked_dates' AND column_name = 'start_date'
      ) THEN
        ALTER TABLE doctor_blocked_dates ALTER COLUMN start_date DROP NOT NULL;
        UPDATE doctor_blocked_dates SET blocked_date = start_date WHERE blocked_date IS NULL;
      END IF;

      IF EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name = 'doctor_blocked_dates' AND column_name = 'end_date'
      ) THEN
        ALTER TABLE doctor_blocked_dates ALTER COLUMN end_date DROP NOT NULL;
      END IF;
    END $$;

    DO $$
    DECLARE
      fk_rec RECORD;
    BEGIN
      FOR fk_rec IN (
        SELECT conname FROM pg_constraint
         WHERE conrelid = 'doctor_blocked_dates'::regclass AND contype = 'f'
      ) LOOP
        EXECUTE format('ALTER TABLE doctor_blocked_dates DROP CONSTRAINT IF EXISTS %I', fk_rec.conname);
      END LOOP;
    END $$;
  `);
}

/**
 * Not reversible. The columns may have been created by 1790401179057 rather
 * than here, the dropped foreign keys pointed at different tables depending on
 * which migration created the table, and the start_date copy is data.
 * Rolling back past this point leaves the table as it is.
 */
export async function down(_pgm: MigrationBuilder): Promise<void> {
  // Intentionally empty: see the comment above.
}
