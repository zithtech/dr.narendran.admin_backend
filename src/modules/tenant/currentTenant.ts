import {pool} from '@/db/pool.js';
import {isTenantId} from '@/db/tenantContext.js';

/**
 * The tenant that owns the database this API is connected to (e.g. hms_narendran
 * -> T-NARENDRAN). Accounts that log in against this database (admin users,
 * doctors, patients) belong to it, so it is the `tid` written into their tokens.
 *
 * `tenants` is exempt from row-level security, so this lookup does not depend on
 * a tenant scope. Cached after the first successful lookup.
 */
let cached: string | null | undefined;

export async function resolveHomeTenantId(): Promise<string | null> {
  if (cached !== undefined) return cached;
  try {
    const {rows} = await pool.query<{id: string}>(
      `SELECT id::text AS id FROM tenants WHERE LOWER(database_name) = LOWER(current_database()) LIMIT 1`,
    );
    const id = rows[0]?.id;
    cached = isTenantId(id) ? id : null;
  } catch {
    // Not cached: retry on the next login (e.g. the database was briefly unreachable).
    return null;
  }
  return cached;
}

/** Test hook. */
export function resetHomeTenantCache(): void {
  cached = undefined;
}
