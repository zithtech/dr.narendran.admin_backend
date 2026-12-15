import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * One row per doctor, branch, day and time window. The service already checks
 * this before saving; the index also covers writes that do not go through it.
 *
 * Identical rows left from before that check are removed first, keeping the
 * active one and then the oldest. Rows without a branch (written by the doctor
 * app) are not touched and not covered, because NULLs never conflict.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DO $$
    BEGIN
      IF (SELECT count(*) FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = 'doctor_availability'
             AND column_name IN ('branch_id', 'start_time', 'end_time')) < 3 THEN
        RETURN;
      END IF;

      -- The table forces row-level security; without this only the primary
      -- tenant's duplicates would be visible to the DELETE.
      PERFORM set_config('app.is_master_admin', 'true', true);

      DELETE FROM doctor_availability a
       USING (
         SELECT id, row_number() OVER (
                  PARTITION BY doctor_id, branch_id, day_of_week, start_time, end_time
                  ORDER BY (UPPER(status) = 'ACTIVE') DESC, created_at, id
                ) AS position
           FROM doctor_availability
          WHERE doctor_id IS NOT NULL AND branch_id IS NOT NULL
       ) ranked
       WHERE a.id = ranked.id AND ranked.position > 1;

      CREATE UNIQUE INDEX IF NOT EXISTS uq_doctor_availability_schedule
        ON doctor_availability (doctor_id, branch_id, day_of_week, start_time, end_time);

      PERFORM set_config('app.is_master_admin', '', true);
    END $$;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql('DROP INDEX IF EXISTS uq_doctor_availability_schedule');
}
