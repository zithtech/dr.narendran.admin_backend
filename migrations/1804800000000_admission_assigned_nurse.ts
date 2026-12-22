import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * The nurse assigned to an admission, chosen in Bed Booking from Staff Management
 * (hospital_staff, role Nurse). Removing the staff record leaves the admission without
 * a nurse rather than blocking the removal.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE bed_bookings
      ADD COLUMN IF NOT EXISTS assigned_nurse_id UUID REFERENCES hospital_staff(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS idx_bed_bookings_assigned_nurse ON bed_bookings(assigned_nurse_id);
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP INDEX IF EXISTS idx_bed_bookings_assigned_nurse;
    ALTER TABLE bed_bookings DROP COLUMN IF EXISTS assigned_nurse_id;
  `);
}
