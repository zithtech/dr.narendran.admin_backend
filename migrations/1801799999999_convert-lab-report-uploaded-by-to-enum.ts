import { type MigrationBuilder } from 'node-pg-migrate';

export const shorthands = undefined;

/**
 * Prerequisite for 1801800000000_add-admin-doctor-to-lab-report-uploaded-by-enum.
 *
 * 1791230000000_create-lab-test-reports created `lab_test_reports.uploaded_by`
 * as a uuid (the uploader's id). The code has since used it as a role
 * (`lab_report_uploaded_by_enum`: 'LAB' | 'PATIENT') with the uploader's id in
 * `uploaded_by_id`, but that conversion was applied to the shared database
 * outside the migration chain. Without it, a database built from these
 * migrations fails at 1801800000000 (the enum does not exist) and at every
 * query that reads `uploaded_by_id`.
 *
 * Every step is guarded, so on a database that already has the enum and the
 * column (the shared database) this migration changes nothing. On a database
 * built from the chain it converts existing rows: the old uuid moves to
 * `uploaded_by_id`, and the role is 'LAB' when that id is a lab portal user,
 * otherwise 'PATIENT' (the only two uploaders at the time).
 *
 * The timestamp sorts it just before 1801800000000; migrations run with
 * --check-order false, so it also runs on databases that already applied that
 * one.
 *
 * The same migration exists in dr.narendran.backend (both repos share one
 * database); the guards make running it from either repo safe.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE t.typname = 'lab_report_uploaded_by_enum'
          AND n.nspname = current_schema()
      ) THEN
        CREATE TYPE lab_report_uploaded_by_enum AS ENUM ('LAB', 'PATIENT');
      END IF;
    END
    $$;
  `);

  pgm.sql(`ALTER TABLE lab_test_reports ADD COLUMN IF NOT EXISTS uploaded_by_id uuid;`);

  // Convert only while uploaded_by is still the original uuid column.
  // (A subquery is not allowed in ALTER COLUMN ... USING, hence the
  // add / fill / drop / rename sequence.)
  pgm.sql(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'lab_test_reports'
          AND column_name = 'uploaded_by'
          AND data_type = 'uuid'
      ) THEN
        ALTER TABLE lab_test_reports ADD COLUMN uploaded_by_role lab_report_uploaded_by_enum;

        UPDATE lab_test_reports r
        SET uploaded_by_id = COALESCE(r.uploaded_by_id, r.uploaded_by),
            uploaded_by_role = CASE
              WHEN EXISTS (SELECT 1 FROM lab_portal_users u WHERE u.id = r.uploaded_by)
                THEN 'LAB'::lab_report_uploaded_by_enum
              ELSE 'PATIENT'::lab_report_uploaded_by_enum
            END;

        ALTER TABLE lab_test_reports DROP COLUMN uploaded_by;
        ALTER TABLE lab_test_reports RENAME COLUMN uploaded_by_role TO uploaded_by;
        ALTER TABLE lab_test_reports ALTER COLUMN uploaded_by SET NOT NULL;
      END IF;
    END
    $$;
  `);
}

export async function down(_pgm: MigrationBuilder): Promise<void> {
  // No-op, like 1801800000000: on the shared database this migration changed
  // nothing, and reversing the conversion elsewhere would have to guess which
  // rows to turn back into a bare uuid.
}
