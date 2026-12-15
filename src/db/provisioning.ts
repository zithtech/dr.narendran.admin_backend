import pg from 'pg';

import {env} from '@/config/env.js';

/**
 * Connections for creating, migrating and dropping tenant databases.
 *
 * The runtime pool may log in as the row-level-security role from
 * sql/create_app_rls_role.sql, which is NOCREATEDB and owns nothing, so it
 * cannot CREATE or DROP a database or create a tenant's schema. Those steps run
 * here instead, as the owner login (PROVISIONING_DATABASE_URL, else
 * DATABASE_URL), on short-lived clients that are always closed.
 */

function urlFor(database?: string): string {
  const url = new URL(env.PROVISIONING_DATABASE_URL_ACTIVE);
  if (database) url.pathname = `/${database}`;
  return url.toString();
}

/** Runs `fn` on a dedicated owner connection, to the given database or the main one. */
export async function withProvisioningClient<T>(
  fn: (client: pg.Client) => Promise<T>,
  database?: string,
): Promise<T> {
  const client = new pg.Client({
    connectionString: urlFor(database),
    ssl: env.DB_SSL
      ? {rejectUnauthorized: env.DB_SSL_REJECT_UNAUTHORIZED}
      : false,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

function loginOf(connectionString: string | undefined): string | null {
  if (!connectionString) return null;
  try {
    const user = decodeURIComponent(new URL(connectionString).username);
    return user || null;
  } catch {
    return null;
  }
}

/**
 * The runtime role that must be granted access to a new tenant database, or
 * null when the API runs as the provisioning login itself (nothing to grant).
 */
export function runtimeRoleNeedingGrants(): string | null {
  if (env.IS_TEST) return null;
  const runtime = loginOf(env.APP_DATABASE_URL);
  const owner = loginOf(env.PROVISIONING_DATABASE_URL_ACTIVE);
  return runtime && runtime !== owner ? runtime : null;
}

/**
 * Gives the runtime role the access sql/create_app_rls_role.sql grants
 * (steps 2-3), inside a freshly migrated tenant database. `client` must be
 * connected to that database as its owner.
 */
export async function grantRuntimeRoleAccess(
  client: pg.Client,
  databaseName: string,
  role: string,
): Promise<void> {
  const db = pg.escapeIdentifier(databaseName);
  const r = pg.escapeIdentifier(role);
  const statements = [
    `GRANT CONNECT, TEMPORARY ON DATABASE ${db} TO ${r}`,
    `GRANT USAGE, CREATE ON SCHEMA public TO ${r}`,
    `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public TO ${r}`,
    `GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${r}`,
    `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${r}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES TO ${r}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ${r}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO ${r}`,
  ];
  for (const sql of statements) {
    await client.query(sql);
  }
}

/**
 * Ends other sessions on a tenant database and drops it. Database names cannot
 * be bound as $n parameters; the name is quoted with pg.escapeIdentifier, and
 * callers pass names already checked by validateDatabaseName.
 */
export async function dropTenantDatabase(databaseName: string): Promise<void> {
  const quoted = pg.escapeIdentifier(databaseName);
  await withProvisioningClient(async admin => {
    await admin.query(
      `SELECT pg_terminate_backend(pid)
       FROM pg_stat_activity
       WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [databaseName],
    );
    await admin.query(`DROP DATABASE IF EXISTS ${quoted}`); // eslint-disable-line no-restricted-syntax -- escaped identifier
  });
}
