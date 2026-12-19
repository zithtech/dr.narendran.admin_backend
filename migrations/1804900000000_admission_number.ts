import type {MigrationBuilder} from 'node-pg-migrate';

/**
 * A real admission number for every admission, e.g. ADM-2026-00001: numbered per tenant
 * and per year, in the order admissions were created. The backend gives new admissions
 * the next number; existing admissions are numbered here.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE bed_bookings ADD COLUMN IF NOT EXISTS admission_number VARCHAR(30);

    -- At least five digits, never fewer: LPAD alone would cut 100000 down to 10000 and
    -- give two admissions the same number. The backend counts on past 99999 the same way.
    WITH ranked AS (
      SELECT id, EXTRACT(YEAR FROM created_at)::int AS year,
             ROW_NUMBER() OVER (
               PARTITION BY tenant_id, EXTRACT(YEAR FROM created_at)
               ORDER BY created_at, id
             )::text AS n
        FROM bed_bookings
    ), numbered AS (
      SELECT id, 'ADM-' || year || '-' || LPAD(n, GREATEST(5, LENGTH(n)), '0') AS admission_number
        FROM ranked
    )
    UPDATE bed_bookings k
       SET admission_number = numbered.admission_number
      FROM numbered
     WHERE numbered.id = k.id AND k.admission_number IS NULL;

    CREATE UNIQUE INDEX IF NOT EXISTS uq_bed_bookings_admission_number
      ON bed_bookings(tenant_id, admission_number);
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP INDEX IF EXISTS uq_bed_bookings_admission_number;
    ALTER TABLE bed_bookings DROP COLUMN IF EXISTS admission_number;
  `);
}
