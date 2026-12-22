import type {MigrationBuilder} from 'node-pg-migrate';

/**
 * A patient correction on an admission ("Edited" event) records which patient the
 * admission was recorded for and which it was corrected to, so the audit trail says
 * whose admission it was. Other events leave both empty.
 *
 * Rolling back keeps that record: the two patient ids are written into the event's
 * reason before the columns go.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE bed_booking_events
      ADD COLUMN IF NOT EXISTS from_patient_id UUID REFERENCES patients(id),
      ADD COLUMN IF NOT EXISTS to_patient_id UUID REFERENCES patients(id);
    ALTER TABLE bed_booking_events
      ADD CONSTRAINT ck_bed_booking_events_patients CHECK (
        (from_patient_id IS NULL) = (to_patient_id IS NULL)
      );
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    UPDATE bed_booking_events
       SET reason = CONCAT_WS('. ', reason,
             'Patient changed from ' || from_patient_id || ' to ' || to_patient_id)
     WHERE from_patient_id IS NOT NULL;
    ALTER TABLE bed_booking_events
      DROP CONSTRAINT IF EXISTS ck_bed_booking_events_patients,
      DROP COLUMN IF EXISTS from_patient_id,
      DROP COLUMN IF EXISTS to_patient_id;
  `);
}
