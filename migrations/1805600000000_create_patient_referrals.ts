import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Onward referrals: a doctor sends a patient to another doctor or specialist
 * (for example a dentist), from Step 6 of the patient workflow.
 *
 * Not the `referrals` table: that one is the directory of referral partners
 * (who send patients to the hospital). A referral here points at whoever the
 * patient is sent to — one of the hospital's doctors, an alliance doctor, a
 * referral partner, or a name typed in — and keeps that name in `target_name`
 * so it still reads right if the linked record is removed.
 *
 * `prescription_id` is optional: the referral can be printed on a
 * prescription, or stand on its own.
 *
 * tenant_id, its default and the tenant isolation policy are added by the
 * existing trg_enforce_tenant_isolation event trigger (migration 1803100000000).
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS patient_referrals (
      id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      patient_id                uuid NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
      prescription_id           uuid REFERENCES prescriptions(id) ON DELETE SET NULL,
      referring_doctor_id       uuid REFERENCES doctors(id) ON DELETE SET NULL,
      target_type               varchar(20) NOT NULL
        CHECK (target_type IN ('DOCTOR', 'ALLIANCE_DOCTOR', 'REFERRAL_PARTNER', 'OTHER')),
      target_doctor_id          uuid REFERENCES doctors(id) ON DELETE SET NULL,
      target_alliance_doctor_id uuid REFERENCES alliance_doctors(id) ON DELETE SET NULL,
      target_referral_id        uuid REFERENCES referrals(id) ON DELETE SET NULL,
      target_name               varchar(255) NOT NULL,
      specialty                 varchar(150),
      reason                    text NOT NULL,
      urgency                   varchar(20) NOT NULL DEFAULT 'ROUTINE'
        CHECK (urgency IN ('ROUTINE', 'SOON', 'URGENT')),
      notes                     text,
      status                    varchar(20) NOT NULL DEFAULT 'REFERRED'
        CHECK (status IN ('REFERRED', 'SEEN', 'CANCELLED')),
      referred_on               date NOT NULL DEFAULT CURRENT_DATE,
      created_by                uuid,
      created_at                timestamptz NOT NULL DEFAULT now(),
      updated_at                timestamptz NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_patient_referrals_patient ON patient_referrals(patient_id, referred_on DESC);
    CREATE INDEX IF NOT EXISTS idx_patient_referrals_prescription ON patient_referrals(prescription_id)
      WHERE prescription_id IS NOT NULL;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`DROP TABLE IF EXISTS patient_referrals;`);
}
