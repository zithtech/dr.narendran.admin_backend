import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Shift Management columns that ensureAttendanceTables() added at runtime on
 * main, before runtime DDL moved to migrations (1803700000001 creates the
 * tables themselves).
 *
 * Idempotent: databases that already ran that runtime code have every column
 * here, so each statement is IF NOT EXISTS, and the backfill only touches
 * records without a snapshot.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE attendance_shifts ADD COLUMN IF NOT EXISTS description TEXT NULL;
    ALTER TABLE attendance_shifts ADD COLUMN IF NOT EXISTS break_minutes INT NOT NULL DEFAULT 0;
    ALTER TABLE attendance_shifts ADD COLUMN IF NOT EXISTS applicable_roles TEXT[] NULL;
    ALTER TABLE attendance_shifts ADD COLUMN IF NOT EXISTS department VARCHAR(150) NULL;
    ALTER TABLE attendance_shifts ADD COLUMN IF NOT EXISTS created_by UUID NULL;
    ALTER TABLE attendance_shifts ADD COLUMN IF NOT EXISTS updated_by UUID NULL;

    ALTER TABLE user_shift_assignments ALTER COLUMN shift_id DROP NOT NULL;
    ALTER TABLE user_shift_assignments ADD COLUMN IF NOT EXISTS assignment_type VARCHAR(20) NULL;
    ALTER TABLE user_shift_assignments ADD COLUMN IF NOT EXISTS is_week_off BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE user_shift_assignments ADD COLUMN IF NOT EXISTS rotation_pattern JSONB NULL;
    ALTER TABLE user_shift_assignments ADD COLUMN IF NOT EXISTS batch_id UUID NULL;
    ALTER TABLE user_shift_assignments ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE';
    ALTER TABLE user_shift_assignments ADD COLUMN IF NOT EXISTS approval_status VARCHAR(20) NOT NULL DEFAULT 'APPROVED';
    ALTER TABLE user_shift_assignments ADD COLUMN IF NOT EXISTS notes TEXT NULL;
    ALTER TABLE user_shift_assignments ADD COLUMN IF NOT EXISTS user_role VARCHAR(150) NULL;
    ALTER TABLE user_shift_assignments ADD COLUMN IF NOT EXISTS cancelled_by UUID NULL;
    ALTER TABLE user_shift_assignments ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ NULL;
    ALTER TABLE user_shift_assignments ADD COLUMN IF NOT EXISTS cancel_reason TEXT NULL;
    CREATE INDEX IF NOT EXISTS idx_user_shift_assign_status ON user_shift_assignments(tenant_id, status, user_id);

    -- Snapshot of the shift a record was worked under, so later edits to the
    -- shift never change history.
    ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS shift_name VARCHAR(100) NULL;
    ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS shift_code VARCHAR(30) NULL;
    ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS shift_start_time TIME NULL;
    ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS shift_end_time TIME NULL;
    ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS shift_break_minutes INT NULL;
    ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS shift_grace_minutes INT NULL;
    ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS shift_assignment_id UUID NULL;
    ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS shift_status VARCHAR(20) NULL;
  `);

  // Records created before snapshots existed keep the timings their shift has
  // now, and are frozen from here on.
  pgm.sql(`
    UPDATE attendance_records r SET
      shift_name = s.name,
      shift_code = s.code,
      shift_start_time = s.start_time,
      shift_end_time = s.end_time,
      shift_break_minutes = COALESCE(s.break_minutes, 0),
      shift_grace_minutes = s.grace_period_minutes,
      shift_status = 'ASSIGNED'
    FROM attendance_shifts s
    WHERE r.shift_id = s.id AND r.shift_name IS NULL;
  `);
}

/**
 * Not reversed: these shift management columns and shift snapshots may have
 * existed before migration adoption (created at runtime) and hold active shift
 * schedules and historical attendance snapshots.
 */
export async function down(_pgm: MigrationBuilder): Promise<void> {
  // Intentionally empty: see the comment above.
}
