import type { PoolClient } from 'pg';

import { pool } from '@/db/pool.js';
import { ConflictError, ValidationError } from '@/http/errors.js';
import { getDoctorAvailability as getDoctorAvailabilityRepo } from '@/modules/appointments/appointments.repository.js';

import { isAllDayBlock } from './blockedDateRules.js';
import { lockDoctorSchedule } from './scheduleLock.js';

function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function normalizeDateString(raw: string | Date | null | undefined, fallback: string): string {
  if (!raw) return fallback;
  if (typeof raw === 'string') return raw.split('T')[0] || fallback;
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) return formatLocalDate(raw);
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? fallback : formatLocalDate(parsed);
}

function formatBlockedDateRow<
  T extends {
    blocked_date?: string | Date | null | undefined;
    start_date?: string | Date | null | undefined;
    start_time?: string | null | undefined;
    end_time?: string | null | undefined;
  },
>(row: T) {
  const todayStr = formatLocalDate(new Date());
  const bDate = normalizeDateString(row.blocked_date ?? row.start_date, todayStr);
  const sTime = (row.start_time || '00:00:00').slice(0, 5);
  const eTime = (row.end_time || '23:59:00').slice(0, 5);
  const isAllDay = isAllDayBlock(sTime, eTime);

  let status: 'UPCOMING' | 'TODAY' | 'PAST' = 'UPCOMING';
  if (bDate === todayStr) {
    status = 'TODAY';
  } else if (bDate < todayStr) {
    status = 'PAST';
  }

  return {
    ...row,
    blocked_date: bDate,
    start_time: sTime,
    end_time: eTime,
    is_all_day: isAllDay,
    status,
  };
}

export interface CreateAvailabilityInput {
  doctor_id: string;
  branch_id: string;
  day_of_week: string;
  start_time: string;
  end_time: string;
  status: 'ACTIVE' | 'INACTIVE';
  slot_length?: number | undefined;
}

interface ScheduleEntry {
  branch_id: string;
  day_of_week: string;
  start_time: string;
  end_time: string;
  status: 'ACTIVE' | 'INACTIVE';
  slot_length: number;
}

interface ScheduleRow {
  id: string;
  branch_id: string | null;
  day_of_week: string;
  start_time: string;
  end_time: string;
  status: string;
}

const withSeconds = (time: string) => (time.length === 5 ? `${time}:00` : time);

function toScheduleEntry(data: CreateAvailabilityInput): ScheduleEntry {
  const start_time = withSeconds(data.start_time);
  const end_time = withSeconds(data.end_time);
  if (end_time <= start_time) {
    throw new ValidationError('End time must be after the start time.');
  }
  return {
    branch_id: data.branch_id,
    day_of_week: data.day_of_week,
    start_time,
    end_time,
    status: data.status,
    slot_length: data.slot_length && data.slot_length > 0 ? data.slot_length : 30,
  };
}

/** Same branch, day and times. Status is left out: an inactive copy is still a copy. */
function isSameSchedule(row: ScheduleRow, entry: ScheduleEntry): boolean {
  return (
    row.branch_id?.toLowerCase() === entry.branch_id.toLowerCase() &&
    row.day_of_week === entry.day_of_week &&
    String(row.start_time).slice(0, 8) === entry.start_time &&
    String(row.end_time).slice(0, 8) === entry.end_time
  );
}

/**
 * Runs `fn` in a transaction that holds the doctor's schedule lock, so two
 * saves for one doctor cannot both pass the conflict check and then both write.
 */
async function withDoctorScheduleLock<T>(
  doctorId: string,
  fn: (db: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockDoctorSchedule(client, doctorId);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    if ((err as { code?: string }).code === '23505') {
      throw new ConflictError(
        'This doctor already has an identical schedule for this day, time and branch.',
        { cause: err },
      );
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Rejects an identical entry (same day, time and branch) whatever its status,
 * and an active entry that overlaps another active one at any branch.
 */
async function assertNoScheduleConflict(
  db: PoolClient,
  doctorId: string,
  entry: ScheduleEntry,
  ignoreId?: string,
): Promise<void> {
  const { rows } = await db.query<ScheduleRow>(
    `SELECT id, branch_id, day_of_week, start_time, end_time, status
     FROM doctor_availability
     WHERE doctor_id = $1 AND day_of_week = $2 AND ($3::uuid IS NULL OR id <> $3::uuid)
     ORDER BY start_time`,
    [doctorId, entry.day_of_week, ignoreId ?? null],
  );
  const day = entry.day_of_week.charAt(0) + entry.day_of_week.slice(1).toLowerCase();
  const range = (from: string, to: string) =>
    `${String(from).slice(0, 5)} - ${String(to).slice(0, 5)}`;

  const duplicate = rows.find((row) => isSameSchedule(row, entry));
  if (duplicate) {
    const inactive = duplicate.status.toUpperCase() !== 'ACTIVE';
    throw new ConflictError(
      `A schedule for ${day} (${range(entry.start_time, entry.end_time)}) already exists at this branch${inactive ? ' and is inactive. Edit that schedule instead.' : '.'
      }`,
    );
  }

  if (entry.status !== 'ACTIVE') return;
  const overlapping = rows.find(
    (row) =>
      row.status.toUpperCase() === 'ACTIVE' &&
      entry.start_time < String(row.end_time).slice(0, 8) &&
      entry.end_time > String(row.start_time).slice(0, 8),
  );
  if (overlapping) {
    throw new ConflictError(
      `Schedule overlaps with an existing ${day} schedule (${range(overlapping.start_time, overlapping.end_time)}).`,
    );
  }
}

/**
 * The lists show identical rows once. Older data can still hold such copies, so
 * changing or deleting the visible row has to take its copies along; otherwise
 * the old schedule would reappear.
 */
async function deleteHiddenCopies(db: PoolClient, id: string): Promise<void> {
  await db.query(
    `DELETE FROM doctor_availability copy
     USING doctor_availability shown
     WHERE shown.id = $1 AND copy.id <> shown.id
       AND copy.doctor_id = shown.doctor_id AND copy.branch_id = shown.branch_id
       AND copy.day_of_week = shown.day_of_week AND copy.status = shown.status
       AND copy.start_time = shown.start_time AND copy.end_time = shown.end_time`,
    [id],
  );
}

export class DoctorAvailabilityService {
  async getDoctorAvailability(doctorId: string, date: string, locationId?: string | null) {
    return getDoctorAvailabilityRepo(doctorId, date, locationId);
  }

  async getAllAvailabilities(doctorId?: string) {
    const client = await pool.connect();
    try {
      const { rows } = await client.query(
        `
        SELECT 
          a.id,
          a.doctor_id,
          a.branch_id,
          a.day_of_week,
          a.start_time,
          a.end_time,
          a.status,
          COALESCE(a.slot_length, 30) as slot_length,
          a.created_at,
          a.updated_at,
          b.name as branch_name,
          d.name as doctor_name,
          d.specialization as doctor_specialization,
          d.qualification as doctor_qualification,
          d.profile_image_url as doctor_image,
          h.name as hospital_name
        FROM doctor_availability a
        INNER JOIN doctors d ON a.doctor_id = d.id
        INNER JOIN hospital_branches b ON a.branch_id = b.id
        LEFT JOIN hospitals h ON d.hospital_id = h.id
        WHERE ($1::uuid IS NULL OR a.doctor_id = $1)
        ORDER BY 
          d.name ASC,
          CASE a.day_of_week
            WHEN 'MONDAY' THEN 1
            WHEN 'TUESDAY' THEN 2
            WHEN 'WEDNESDAY' THEN 3
            WHEN 'THURSDAY' THEN 4
            WHEN 'FRIDAY' THEN 5
            WHEN 'SATURDAY' THEN 6
            WHEN 'SUNDAY' THEN 7
            ELSE 8
          END,
          a.start_time ASC
      `,
        [doctorId || null],
      );
      // Deduplicate schedules to prevent duplicate display
      const seen = new Set<string>();
      const uniqueRows: typeof rows = [];
      for (const r of rows) {
        const key = `${r.doctor_id}_${r.branch_id}_${r.day_of_week}_${String(r.start_time).slice(0, 5)}_${String(r.end_time).slice(0, 5)}_${r.status}`;
        if (!seen.has(key)) {
          seen.add(key);
          uniqueRows.push(r);
        }
      }
      return uniqueRows;
    } finally {
      client.release();
    }
  }

  async getAvailabilityByDoctor(doctorId: string) {
    const client = await pool.connect();
    try {
      const { rows } = await client.query(
        `
        SELECT 
          a.id,
          a.doctor_id,
          a.branch_id,
          a.day_of_week,
          a.start_time,
          a.end_time,
          a.status,
          COALESCE(a.slot_length, 30) as slot_length,
          a.created_at,
          a.updated_at,
          b.name as branch_name,
          d.name as doctor_name,
          d.specialization as doctor_specialization,
          d.qualification as doctor_qualification,
          d.profile_image_url as doctor_image,
          h.name as hospital_name
        FROM doctor_availability a
        INNER JOIN doctors d ON a.doctor_id = d.id
        INNER JOIN hospital_branches b ON a.branch_id = b.id
        LEFT JOIN hospitals h ON d.hospital_id = h.id
        WHERE a.doctor_id = $1
        ORDER BY 
          CASE a.day_of_week
            WHEN 'MONDAY' THEN 1
            WHEN 'TUESDAY' THEN 2
            WHEN 'WEDNESDAY' THEN 3
            WHEN 'THURSDAY' THEN 4
            WHEN 'FRIDAY' THEN 5
            WHEN 'SATURDAY' THEN 6
            WHEN 'SUNDAY' THEN 7
            ELSE 8
          END,
          a.start_time
      `,
        [doctorId],
      );
      // Deduplicate schedules to prevent duplicate display
      const seen = new Set<string>();
      const uniqueRows: typeof rows = [];
      for (const r of rows) {
        const key = `${r.doctor_id}_${r.branch_id}_${r.day_of_week}_${String(r.start_time).slice(0, 5)}_${String(r.end_time).slice(0, 5)}_${r.status}`;
        if (!seen.has(key)) {
          seen.add(key);
          uniqueRows.push(r);
        }
      }
      return uniqueRows;
    } finally {
      client.release();
    }
  }

  async createAvailability(data: CreateAvailabilityInput) {
    const entry = toScheduleEntry(data);
    return withDoctorScheduleLock(data.doctor_id, async (db) => {
      await assertNoScheduleConflict(db, data.doctor_id, entry);
      const { rows } = await db.query(
        `INSERT INTO doctor_availability (doctor_id, branch_id, day_of_week, start_time, end_time, status, slot_length, created_at, updated_at) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW()) RETURNING *`,
        [
          data.doctor_id,
          entry.branch_id,
          entry.day_of_week,
          entry.start_time,
          entry.end_time,
          entry.status,
          entry.slot_length,
        ],
      );
      return rows[0];
    });
  }

  async updateAvailability(id: string, data: CreateAvailabilityInput) {
    const entry = toScheduleEntry(data);
    // The entry keeps its own doctor, so the check must use that one and not
    // whichever doctor_id the request carries.
    const { rows: owner } = await pool.query<{ doctor_id: string }>(
      'SELECT doctor_id FROM doctor_availability WHERE id = $1',
      [id],
    );
    const doctorId = owner[0]?.doctor_id;
    if (!doctorId) return null;

    return withDoctorScheduleLock(doctorId, async (db) => {
      const { rows: currentRows } = await db.query<ScheduleRow>(
        `SELECT id, branch_id, day_of_week, start_time, end_time, status
         FROM doctor_availability WHERE id = $1`,
        [id],
      );
      const current = currentRows[0];
      if (!current) return null;

      // A slot-length change cannot create a conflict, so it stays possible on
      // schedules that already overlapped before this check existed.
      const scheduleChanged =
        !isSameSchedule(current, entry) ||
        current.status.toUpperCase() !== entry.status;
      if (scheduleChanged) {
        await deleteHiddenCopies(db, id);
        await assertNoScheduleConflict(db, doctorId, entry, id);
      }

      const { rows } = await db.query(
        `UPDATE doctor_availability 
         SET branch_id = $1, day_of_week = $2, start_time = $3, end_time = $4, status = $5, slot_length = $6, updated_at = NOW() 
         WHERE id = $7 RETURNING *`,
        [
          entry.branch_id,
          entry.day_of_week,
          entry.start_time,
          entry.end_time,
          entry.status,
          entry.slot_length,
          id,
        ],
      );
      return rows[0] || null;
    });
  }

  async updateSlotLengthForDoctor(doctorId: string, slotLength: number) {
    const client = await pool.connect();
    try {
      const { rows } = await client.query(
        `UPDATE doctor_availability 
         SET slot_length = $1, updated_at = NOW() 
         WHERE doctor_id = $2 
         RETURNING *`,
        [slotLength, doctorId],
      );
      return rows;
    } finally {
      client.release();
    }
  }

  async deleteAvailability(id: string) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await deleteHiddenCopies(client, id);
      const { rowCount } = await client.query(
        'DELETE FROM doctor_availability WHERE id = $1',
        [id],
      );
      await client.query('COMMIT');
      return rowCount !== null && rowCount > 0;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async ensureBlockedDatesTable() {
    const client = await pool.connect();
    try {
      // 1. Create table if not present
      await client.query(`
        CREATE TABLE IF NOT EXISTS doctor_blocked_dates (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          doctor_id UUID NOT NULL,
          blocked_date DATE,
          start_time TIME NOT NULL DEFAULT '00:00:00',
          end_time TIME NOT NULL DEFAULT '23:59:59',
          reason TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);

      // 2. Ensure all expected columns exist (handles preexisting table from earlier migrations)
      await client.query(`
        ALTER TABLE doctor_blocked_dates ADD COLUMN IF NOT EXISTS blocked_date DATE;
        ALTER TABLE doctor_blocked_dates ADD COLUMN IF NOT EXISTS start_time TIME NOT NULL DEFAULT '00:00:00';
        ALTER TABLE doctor_blocked_dates ADD COLUMN IF NOT EXISTS end_time TIME NOT NULL DEFAULT '23:59:59';
        ALTER TABLE doctor_blocked_dates ADD COLUMN IF NOT EXISTS reason TEXT;
        ALTER TABLE doctor_blocked_dates ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
        ALTER TABLE doctor_blocked_dates ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
      `);

      // 3. Relax older constraints if legacy columns (start_date, end_date) exist
      await client.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'doctor_blocked_dates' AND column_name = 'start_date'
          ) THEN
            ALTER TABLE doctor_blocked_dates ALTER COLUMN start_date DROP NOT NULL;
            UPDATE doctor_blocked_dates SET blocked_date = start_date WHERE blocked_date IS NULL;
          END IF;

          IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'doctor_blocked_dates' AND column_name = 'end_date'
          ) THEN
            ALTER TABLE doctor_blocked_dates ALTER COLUMN end_date DROP NOT NULL;
          END IF;
        END $$;
      `);

      // 4. Safely drop foreign key constraint on doctor_id if it references users(id)
      // which fails when referencing doctors table IDs.
      await client.query(`
        DO $$
        DECLARE
          fk_rec RECORD;
        BEGIN
          FOR fk_rec IN (
            SELECT conname 
            FROM pg_constraint 
            WHERE conrelid = 'doctor_blocked_dates'::regclass 
              AND contype = 'f'
          ) LOOP
            BEGIN
              EXECUTE format('ALTER TABLE doctor_blocked_dates DROP CONSTRAINT IF EXISTS %I', fk_rec.conname);
            EXCEPTION WHEN OTHERS THEN
              NULL;
            END;
          END LOOP;
        END $$;
      `);
    } catch (err) {
      console.error('[DoctorAvailabilityService] Schema setup error on doctor_blocked_dates:', err);
    } finally {
      client.release();
    }
  }

  async getBlockedDatesByDoctor(doctorId: string) {
    await this.ensureBlockedDatesTable();
    const client = await pool.connect();
    try {
      let hasLegacyCols = false;
      try {
        const checkRes = await client.query(
          `SELECT 1 FROM information_schema.columns WHERE table_name = 'doctor_blocked_dates' AND column_name = 'start_date'`
        );
        hasLegacyCols = (checkRes.rowCount ?? 0) > 0;
      } catch {
        hasLegacyCols = false;
      }

      const dateColExpr = hasLegacyCols
        ? 'COALESCE(blocked_date, start_date::date)'
        : 'blocked_date';

      const { rows } = await client.query<{
        id: string;
        doctor_id: string;
        blocked_date: string | Date | null;
        start_time: string;
        end_time: string;
        reason: string | null;
        created_at: string | Date;
        updated_at: string | Date;
      }>(
        `SELECT id, doctor_id, to_char(${dateColExpr}, 'YYYY-MM-DD') as blocked_date, start_time, end_time, reason, created_at, updated_at
         FROM doctor_blocked_dates
         WHERE doctor_id = $1
         ORDER BY ${dateColExpr} ASC, start_time ASC`,
        [doctorId]
      );

      // Deduplicate rows so duplicate blocked dates are never returned or displayed
      const seen = new Set<string>();
      const uniqueRows: ReturnType<typeof formatBlockedDateRow>[] = [];
      for (const r of rows) {
        const formatted = formatBlockedDateRow(r);
        const key = `${formatted.blocked_date}_${formatted.start_time}_${formatted.end_time}`;
        if (!seen.has(key)) {
          seen.add(key);
          uniqueRows.push(formatted);
        }
      }

      return uniqueRows;
    } finally {
      client.release();
    }
  }

  async createBlockedDate(data: {
    doctor_id: string;
    blocked_date: string;
    start_time: string;
    end_time: string;
    reason?: string | null | undefined;
  }) {
    await this.ensureBlockedDatesTable();
    const client = await pool.connect();
    try {
      let startTime = data.start_time || '00:00:00';
      let endTime = data.end_time || '23:59:59';
      if (startTime.length === 5) startTime += ':00';
      if (endTime.length === 5) endTime += ':00';

      // Normalize date YYYY-MM-DD
      let normalizedDate = data.blocked_date.trim();
      if (/^\d{2}[-/]\d{2}[-/]\d{4}$/.test(normalizedDate)) {
        const parts = normalizedDate.split(/[-/]/);
        normalizedDate = `${parts[2]}-${parts[1]}-${parts[0]}`;
      }

      // Check if legacy start_date / end_date columns exist
      let hasLegacyCols = false;
      try {
        const checkRes = await client.query(
          `SELECT 1 FROM information_schema.columns WHERE table_name = 'doctor_blocked_dates' AND column_name = 'start_date'`
        );
        hasLegacyCols = (checkRes.rowCount ?? 0) > 0;
      } catch {
        hasLegacyCols = false;
      }

      const dateColExpr = hasLegacyCols
        ? 'COALESCE(blocked_date, start_date::date)'
        : 'blocked_date';

      // Check for duplicate or conflicting blocked dates for this doctor
      const { rows: existingBlocks } = await client.query<{
        id: string;
        start_time: string;
        end_time: string;
        reason: string | null;
      }>(
        `SELECT id, start_time, end_time, reason 
         FROM doctor_blocked_dates 
         WHERE doctor_id = $1 AND to_char(${dateColExpr}, 'YYYY-MM-DD') = $2`,
        [data.doctor_id, normalizedDate],
      );

      const isNewAllDay = isAllDayBlock(startTime, endTime);

      for (const ex of existingBlocks) {
        const exStart = String(ex.start_time || '00:00:00').slice(0, 8);
        const exEnd = String(ex.end_time || '23:59:59').slice(0, 8);
        const isExAllDay = isAllDayBlock(exStart, exEnd);

        if (isExAllDay || isNewAllDay) {
          throw new ConflictError(
            `This date (${normalizedDate}) is already blocked for this doctor${ex.reason ? ` (${ex.reason})` : ''
            }. Duplicate blocked dates are not allowed.`
          );
        }

        if (exStart === startTime && exEnd === endTime) {
          throw new ConflictError(
            `This time slot (${startTime.slice(0, 5)} - ${endTime.slice(0, 5)}) is already blocked on ${normalizedDate}.`
          );
        }

        if (startTime < exEnd && endTime > exStart) {
          throw new ConflictError(
            `Blocked time overlaps with an existing block on ${normalizedDate} (${exStart.slice(0, 5)} - ${exEnd.slice(0, 5)}).`
          );
        }
      }

      if (hasLegacyCols) {
        const { rows } = await client.query(
          `INSERT INTO doctor_blocked_dates (doctor_id, blocked_date, start_date, end_date, start_time, end_time, reason, created_at, updated_at)
           VALUES ($1, $2, $2, $2, $3, $4, $5, NOW(), NOW())
           RETURNING *`,
          [data.doctor_id, normalizedDate, startTime, endTime, data.reason || null]
        );
        return rows[0] ? formatBlockedDateRow({ ...rows[0], blocked_date: normalizedDate }) : null;
      }

      const { rows } = await client.query(
        `INSERT INTO doctor_blocked_dates (doctor_id, blocked_date, start_time, end_time, reason, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
         RETURNING *`,
        [data.doctor_id, normalizedDate, startTime, endTime, data.reason || null]
      );
      return rows[0] ? formatBlockedDateRow({ ...rows[0], blocked_date: normalizedDate }) : null;
    } finally {
      client.release();
    }
  }

  async updateBlockedDate(
    id: string,
    data: {
      blocked_date?: string | undefined;
      start_time?: string | undefined;
      end_time?: string | undefined;
      reason?: string | null | undefined;
    }
  ) {
    await this.ensureBlockedDatesTable();
    const client = await pool.connect();
    try {
      let startTime = data.start_time;
      let endTime = data.end_time;
      if (startTime && startTime.length === 5) startTime += ':00';
      if (endTime && endTime.length === 5) endTime += ':00';

      let normalizedDate = data.blocked_date?.trim();
      if (normalizedDate && /^\d{2}[-/]\d{2}[-/]\d{4}$/.test(normalizedDate)) {
        const parts = normalizedDate.split(/[-/]/);
        normalizedDate = `${parts[2]}-${parts[1]}-${parts[0]}`;
      }

      // Check for conflicting blocks excluding the current record
      if (normalizedDate || startTime || endTime) {
        const { rows: currentBlock } = await client.query<{
          doctor_id: string;
          blocked_date: string;
          start_time: string;
          end_time: string;
        }>(
          `SELECT doctor_id, to_char(blocked_date, 'YYYY-MM-DD') as blocked_date, start_time, end_time 
           FROM doctor_blocked_dates WHERE id = $1`,
          [id]
        );

        if (currentBlock.length > 0) {
          const docId = currentBlock[0]!.doctor_id;
          const targetDate = normalizedDate || currentBlock[0]!.blocked_date;
          const targetStart = startTime || String(currentBlock[0]!.start_time).slice(0, 8);
          const targetEnd = endTime || String(currentBlock[0]!.end_time).slice(0, 8);

          const { rows: conflicts } = await client.query<{
            id: string;
            start_time: string;
            end_time: string;
            reason: string | null;
          }>(
            `SELECT id, start_time, end_time, reason 
             FROM doctor_blocked_dates 
             WHERE doctor_id = $1 AND to_char(blocked_date, 'YYYY-MM-DD') = $2 AND id != $3`,
            [docId, targetDate, id]
          );

          const isNewAllDay = isAllDayBlock(targetStart, targetEnd);

          for (const ex of conflicts) {
            const exStart = String(ex.start_time || '00:00:00').slice(0, 8);
            const exEnd = String(ex.end_time || '23:59:59').slice(0, 8);
            const isExAllDay = isAllDayBlock(exStart, exEnd);

            if (isExAllDay || isNewAllDay) {
              throw new ConflictError(
                `This date (${targetDate}) is already blocked for this doctor${ex.reason ? ` (${ex.reason})` : ''
                }.`
              );
            }

            if (targetStart < exEnd && targetEnd > exStart) {
              throw new ConflictError(
                `Blocked time overlaps with an existing block on ${targetDate} (${exStart.slice(0, 5)} - ${exEnd.slice(0, 5)}).`
              );
            }
          }
        }
      }

      const { rows } = await client.query(
        `UPDATE doctor_blocked_dates
         SET blocked_date = COALESCE($1, blocked_date),
             start_time = COALESCE($2, start_time),
             end_time = COALESCE($3, end_time),
             reason = COALESCE($4, reason),
             updated_at = NOW()
         WHERE id = $5
         RETURNING *`,
        [normalizedDate, startTime, endTime, data.reason ?? null, id]
      );
      return rows[0] ? formatBlockedDateRow(rows[0]) : null;
    } finally {
      client.release();
    }
  }

  async deleteBlockedDate(id: string) {
    await this.ensureBlockedDatesTable();
    const client = await pool.connect();
    try {
      const { rowCount } = await client.query(
        'DELETE FROM doctor_blocked_dates WHERE id = $1',
        [id]
      );
      return rowCount !== null && rowCount > 0;
    } finally {
      client.release();
    }
  }
}

export const doctorAvailabilityService = new DoctorAvailabilityService();
