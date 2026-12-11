import type {PoolClient} from 'pg';

/**
 * Held until the surrounding transaction ends. Everything that writes a
 * doctor's weekly schedule must take it before checking or replacing rows.
 */
export async function lockDoctorSchedule(db: PoolClient, doctorId: string): Promise<void> {
  await db.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('doctor_availability:' || lower($1::text), 0))`,
    [doctorId],
  );
}
