/**
 * Shared rules for doctor_blocked_dates, used by the block CRUD service and by
 * appointment booking/rescheduling so both agree on what a block covers.
 */

interface Queryable {
  query: (text: string, values?: unknown[]) => Promise<{ rowCount: number | null }>;
}

/** "HH:MM" or "HH:MM:SS" -> "HH:MM:SS" so string comparison orders correctly. */
function toHms(value: string | null | undefined, fallback: string): string {
  const v = String(value || fallback).trim();
  return v.length === 5 ? `${v}:00` : v.slice(0, 8);
}

/**
 * A block is all-day only when it really spans the whole day. A working-hours
 * block such as 09:00-17:00 is NOT all-day: it must not stop an 18:00 block or
 * an evening appointment.
 */
export function isAllDayBlock(start: string | null | undefined, end: string | null | undefined): boolean {
  return toHms(start, '00:00:00') <= '00:00:00' && toHms(end, '23:59:59') >= '23:59:00';
}

/** Half-open overlap: 09:00-12:00 and 12:00-13:00 do not overlap. */
export function timeRangesOverlap(
  aStart: string | null | undefined,
  aEnd: string | null | undefined,
  bStart: string | null | undefined,
  bEnd: string | null | undefined,
): boolean {
  return (
    toHms(aStart, '00:00:00') < toHms(bEnd, '23:59:59') &&
    toHms(aEnd, '23:59:59') > toHms(bStart, '00:00:00')
  );
}

/**
 * SQL predicate: the block row is all-day, or overlaps [startParam, endParam).
 * Mirrors isAllDayBlock + timeRangesOverlap.
 */
export function blockCoversTimeSql(startParam: string, endParam: string): string {
  return `((start_time <= '00:00:00' AND end_time >= '23:59:00')
           OR (start_time < ${endParam}::time AND end_time > ${startParam}::time))`;
}

/**
 * The expression for a block's date. Older databases also have a legacy
 * `start_date` column; it is detected through the catalog, which never errors,
 * so this is safe to call inside an open transaction (unlike trying a query
 * that references `start_date` and catching the failure, which aborts it).
 */
export async function blockedDateExpr(db: Queryable): Promise<string> {
  const res = await db.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'doctor_blocked_dates'
        AND column_name = 'start_date'`,
  );
  return (res.rowCount ?? 0) > 0 ? 'COALESCE(blocked_date, start_date::date)' : 'blocked_date';
}
