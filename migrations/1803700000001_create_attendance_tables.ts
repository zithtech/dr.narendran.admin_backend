import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Adopts the attendance schema that ensureAttendanceTables()
 * (src/modules/attendance/attendance.repository.ts) used to create at runtime,
 * on the first attendance query after every server start.
 *
 * Idempotent: databases that already ran that code have every object here, so
 * each statement is IF NOT EXISTS / guarded.
 *
 * The tenant_id column default must match DEFAULT_TENANT_ID in the repository
 * (same env variable, same fallback).
 */
const FALLBACK_TENANT_ID = '7718145a-20fb-4c27-89eb-8f1bebf1ab28';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function defaultTenantId(): string {
  const value = (process.env['DEFAULT_TENANT_ID'] ?? '').trim() || FALLBACK_TENANT_ID;
  if (!UUID_RE.test(value)) {
    throw new Error('DEFAULT_TENANT_ID must be a UUID.');
  }
  return value;
}

export async function up(pgm: MigrationBuilder): Promise<void> {
  const tenant = defaultTenantId();

  pgm.sql(`
    CREATE TABLE IF NOT EXISTS attendance_shifts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL DEFAULT '${tenant}'::uuid,
      hospital_id VARCHAR(100) NOT NULL DEFAULT 'default',
      branch_id VARCHAR(100) NULL,
      name VARCHAR(100) NOT NULL,
      code VARCHAR(30) NOT NULL,
      shift_type VARCHAR(30) NOT NULL DEFAULT 'REGULAR',
      applicable_for VARCHAR(20) NOT NULL DEFAULT 'ALL',
      start_time TIME NOT NULL,
      end_time TIME NOT NULL,
      grace_period_minutes INT NOT NULL DEFAULT 15,
      half_day_threshold_hours NUMERIC(4,2) NOT NULL DEFAULT 4.0,
      full_day_threshold_hours NUMERIC(4,2) NOT NULL DEFAULT 8.0,
      color_code VARCHAR(20) NOT NULL DEFAULT '#2563eb',
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_att_shifts_tenant ON attendance_shifts(tenant_id, is_active);

    CREATE TABLE IF NOT EXISTS user_shift_assignments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL DEFAULT '${tenant}'::uuid,
      user_id UUID NOT NULL,
      shift_id UUID NOT NULL REFERENCES attendance_shifts(id) ON DELETE RESTRICT,
      user_type VARCHAR(20) NOT NULL DEFAULT 'STAFF',
      day_of_week INT NULL,
      specific_date DATE NULL,
      effective_from DATE NOT NULL DEFAULT CURRENT_DATE,
      effective_to DATE NULL,
      assigned_by UUID NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_user_shift_assign ON user_shift_assignments(tenant_id, user_id, effective_from);

    CREATE TABLE IF NOT EXISTS attendance_records (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL DEFAULT '${tenant}'::uuid,
      hospital_id VARCHAR(100) NOT NULL DEFAULT 'default',
      branch_id VARCHAR(100) NULL,
      user_id UUID NOT NULL,
      user_type VARCHAR(20) NOT NULL DEFAULT 'STAFF',
      date DATE NOT NULL,
      shift_id UUID REFERENCES attendance_shifts(id) ON DELETE SET NULL,
      check_in_time TIMESTAMPTZ NULL,
      check_out_time TIMESTAMPTZ NULL,
      total_working_minutes INT NOT NULL DEFAULT 0,
      total_break_minutes INT NOT NULL DEFAULT 0,
      overtime_minutes INT NOT NULL DEFAULT 0,
      status VARCHAR(30) NOT NULL DEFAULT 'ABSENT',
      check_in_method VARCHAR(30) NOT NULL DEFAULT 'WEB_PORTAL',
      check_in_ip VARCHAR(50) NULL,
      check_in_device VARCHAR(255) NULL,
      check_in_location JSONB NULL,
      check_out_location JSONB NULL,
      is_manual_entry BOOLEAN NOT NULL DEFAULT false,
      manual_reason TEXT NULL,
      approved_by UUID NULL,
      remarks TEXT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uq_user_att_date UNIQUE (tenant_id, user_id, date)
    );
    CREATE INDEX IF NOT EXISTS idx_att_rec_tenant_date ON attendance_records(tenant_id, date);
    CREATE INDEX IF NOT EXISTS idx_att_rec_user_date ON attendance_records(user_id, date);
    CREATE INDEX IF NOT EXISTS idx_att_rec_status ON attendance_records(status);

    CREATE TABLE IF NOT EXISTS attendance_punches (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL DEFAULT '${tenant}'::uuid,
      attendance_record_id UUID NOT NULL REFERENCES attendance_records(id) ON DELETE CASCADE,
      punch_type VARCHAR(20) NOT NULL,
      punched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ip_address VARCHAR(50) NULL,
      device_info VARCHAR(255) NULL,
      location JSONB NULL,
      verification_status VARCHAR(20) NOT NULL DEFAULT 'VERIFIED',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_att_punches_rec ON attendance_punches(attendance_record_id, punched_at);

    CREATE TABLE IF NOT EXISTS attendance_regularizations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL DEFAULT '${tenant}'::uuid,
      user_id UUID NOT NULL,
      attendance_record_id UUID REFERENCES attendance_records(id) ON DELETE SET NULL,
      date DATE NOT NULL,
      request_type VARCHAR(30) NOT NULL,
      requested_check_in TIMESTAMPTZ NULL,
      requested_check_out TIMESTAMPTZ NULL,
      reason TEXT NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      reviewed_by UUID NULL,
      reviewed_at TIMESTAMPTZ NULL,
      rejection_reason TEXT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_att_reg_tenant_status ON attendance_regularizations(tenant_id, status);
  `);

  // Default hospital shifts, only when no shift exists yet (same rule as the runtime seed).
  pgm.sql(`
    INSERT INTO attendance_shifts (name, code, shift_type, applicable_for, start_time, end_time, grace_period_minutes, color_code)
    SELECT v.name, v.code, v.shift_type, v.applicable_for, v.start_time::time, v.end_time::time, v.grace, v.color
      FROM (VALUES
        ('General Hospital Shift', 'SH-GEN', 'REGULAR', 'ALL', '09:00:00', '17:00:00', 15, '#2563eb'),
        ('Morning Clinical Shift', 'SH-MORN', 'REGULAR', 'DOCTOR', '08:00:00', '14:00:00', 15, '#059669'),
        ('Evening Consultation Shift', 'SH-EVE', 'REGULAR', 'DOCTOR', '15:00:00', '21:00:00', 15, '#d97706'),
        ('Day Nursing & Operational', 'SH-STAFF-DAY', 'REGULAR', 'STAFF', '07:00:00', '15:30:00', 15, '#0891b2'),
        ('Night ICU & Emergency Duty', 'SH-NIGHT', 'NIGHT', 'ALL', '21:30:00', '07:30:00', 15, '#7c3aed')
      ) AS v(name, code, shift_type, applicable_for, start_time, end_time, grace, color)
     WHERE NOT EXISTS (SELECT 1 FROM attendance_shifts);
  `);

  // One-time data fixes the runtime code repeated on every start.
  pgm.sql(`
    UPDATE attendance_records
       SET status = 'PRESENT'
     WHERE check_in_time IS NOT NULL AND status = 'ABSENT';

    -- Admins whose records were saved as STAFF. Each source table is optional and
    -- a failing lookup is skipped, as the runtime try/catch did.
    DO $$
    BEGIN
      IF to_regclass('public.user_accounts') IS NOT NULL THEN
        BEGIN
          UPDATE attendance_records SET user_type = 'ADMIN'
           WHERE user_type = 'STAFF' AND user_id IN (SELECT id FROM user_accounts WHERE lower(role::text) LIKE '%admin%');
        EXCEPTION WHEN others THEN NULL;
        END;
      END IF;
      IF to_regclass('public.users') IS NOT NULL THEN
        BEGIN
          UPDATE attendance_records SET user_type = 'ADMIN'
           WHERE user_type = 'STAFF' AND user_id IN (SELECT id FROM users WHERE lower(role::text) LIKE '%admin%');
        EXCEPTION WHEN others THEN NULL;
        END;
      END IF;
      IF to_regclass('public.admin_users') IS NOT NULL THEN
        BEGIN
          UPDATE attendance_records SET user_type = 'ADMIN'
           WHERE user_type = 'STAFF' AND user_id IN (SELECT id FROM admin_users);
        EXCEPTION WHEN others THEN NULL;
        END;
      END IF;
      IF to_regclass('public.master_admin_users') IS NOT NULL THEN
        BEGIN
          UPDATE attendance_records SET user_type = 'ADMIN'
           WHERE user_type = 'STAFF' AND user_id IN (SELECT id FROM master_admin_users);
        EXCEPTION WHEN others THEN NULL;
        END;
      END IF;
      IF to_regclass('public.tenant_admin_master_login') IS NOT NULL THEN
        BEGIN
          UPDATE attendance_records SET user_type = 'ADMIN'
           WHERE user_type = 'STAFF' AND user_id IN (SELECT id FROM tenant_admin_master_login);
        EXCEPTION WHEN others THEN NULL;
        END;
      END IF;
    END $$;
  `);
}

/** Drops the attendance tables. The data fixes in up() are not reversed. */
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP TABLE IF EXISTS attendance_regularizations;
    DROP TABLE IF EXISTS attendance_punches;
    DROP TABLE IF EXISTS attendance_records;
    DROP TABLE IF EXISTS user_shift_assignments;
    DROP TABLE IF EXISTS attendance_shifts;
  `);
}
