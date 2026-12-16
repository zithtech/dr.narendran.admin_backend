import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Adopts the doctors columns that ensureDoctorColumns()
 * (src/modules/doctors/doctors.service.ts) used to add at runtime and that no
 * earlier migration adds: profile_image_url and gender.
 *
 * The rest of that function is already covered:
 *   - hospital_doctor_settings, doctors.doctor_code, idx_doctors_doctor_code: 1803000000000
 *   - doctors address columns: 1801900000000
 *   - doctors.podcast_url: 1800900000000
 *
 * The doctors table is not created by these migrations, so this is skipped
 * when it does not exist (the runtime code also failed silently then).
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DO $$
    BEGIN
      IF to_regclass('public.doctors') IS NOT NULL THEN
        ALTER TABLE doctors
          ADD COLUMN IF NOT EXISTS profile_image_url TEXT,
          ADD COLUMN IF NOT EXISTS gender VARCHAR(20);
      END IF;
    END $$;
  `);
}

/**
 * Not reversed: on most databases these columns existed before this migration
 * (in the original doctors table or from the runtime code), and dropping them
 * would delete doctor data.
 */
export async function down(_pgm: MigrationBuilder): Promise<void> {
  // Intentionally empty: see the comment above.
}
