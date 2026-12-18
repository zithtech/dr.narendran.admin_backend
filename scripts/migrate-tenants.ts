/**
 * Brings every existing tenant database up to date with migrations-tenant/.
 *
 * createTenant (src/modules/master/master.service.ts) runs that folder only when
 * a tenant is first created, so a migration added later never reaches the
 * tenants that already exist. This runs it on each of them, one at a time, as
 * the owner login (PROVISIONING_DATABASE_URL, else DATABASE_URL), then checks
 * that each database has the unique index on doctors/patients.user_account_id
 * that 1790575606650_repair_unique_user_account_links guarantees.
 *
 *   npm run migrate:tenants                         every tenant in `tenants`
 *   npm run migrate:tenants -- --dry-run            list pending migrations, change nothing
 *   npm run migrate:tenants -- --tenant db_a --tenant db_b
 *   npm run migrate:tenants -- --active-only        skip tenants whose status is not ACTIVE
 *
 * A failing tenant does not stop the others. The exit code is 1 if any tenant
 * failed to migrate or, after migrating, still lacks the index. The main
 * database is not touched here: it keeps using `npm run migrate:up`.
 */
import {fileURLToPath, pathToFileURL} from 'node:url';

import {runner} from 'node-pg-migrate';
import type pg from 'pg';

import {withProvisioningClient} from '@/db/provisioning.js';

import {MISSING_LINK_INDEX_SQL} from '../migrations-tenant/1790575606650_repair_unique_user_account_links.js';

const TENANT_MIGRATIONS_DIR = fileURLToPath(
  new URL('../migrations-tenant', import.meta.url),
);

/** Same rule as DATABASE_NAME_REGEX in src/modules/master/master.service.ts. */
const DATABASE_NAME_REGEX = /^[a-z_][a-z0-9_]{1,62}$/;

export interface Tenant {
  tenant_code: string;
  tenant_name: string;
  database_name: string;
  status: string;
}

export interface TenantResult {
  tenant: Tenant;
  /** Migrations run (or, with --dry-run, that would run). */
  applied: string[];
  /** Tables still without a qualifying unique index on user_account_id. */
  missingIndexes: string[];
  error?: string;
}

export interface RolloutOptions {
  dryRun: boolean;
  activeOnly: boolean;
  only: string[];
}

export interface RolloutDeps {
  listTenants(): Promise<Tenant[]>;
  withTenantClient<T>(
    databaseName: string,
    fn: (client: pg.Client) => Promise<T>,
  ): Promise<T>;
  migrate(client: pg.Client, dryRun: boolean): Promise<string[]>;
  log(line: string): void;
}

export function parseArgs(argv: string[]): RolloutOptions {
  const options: RolloutOptions = {dryRun: false, activeOnly: false, only: []};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--active-only') options.activeOnly = true;
    else if (arg === '--tenant') {
      const name = argv[++i];
      if (!name || name.startsWith('--')) {
        throw new Error('--tenant needs a database name');
      }
      options.only.push(name);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

/** True when the tenant needs attention: it failed, or is still unprotected. */
export function isFailure(result: TenantResult, dryRun: boolean): boolean {
  if (result.error) return true;
  // In a dry run the repair may simply not have run yet.
  return !dryRun && result.missingIndexes.length > 0;
}

export async function migrateTenants(
  options: RolloutOptions,
  deps: RolloutDeps,
): Promise<TenantResult[]> {
  let tenants = await deps.listTenants();

  if (options.only.length > 0) {
    const known = new Set(tenants.map(t => t.database_name));
    const unknown = options.only.filter(name => !known.has(name));
    if (unknown.length > 0) {
      throw new Error(`Not registered in tenants: ${unknown.join(', ')}`);
    }
    tenants = tenants.filter(t => options.only.includes(t.database_name));
  }
  if (options.activeOnly) {
    tenants = tenants.filter(t => t.status === 'ACTIVE');
  }

  deps.log(
    `${options.dryRun ? 'Dry run: ' : ''}${tenants.length} tenant database(s)`,
  );

  const results: TenantResult[] = [];
  for (const tenant of tenants) {
    const result: TenantResult = {tenant, applied: [], missingIndexes: []};
    if (!DATABASE_NAME_REGEX.test(tenant.database_name)) {
      result.error = 'invalid database name, skipped';
    } else {
      try {
        await deps.withTenantClient(tenant.database_name, async client => {
          result.applied = await deps.migrate(client, options.dryRun);
          const missing = await client.query<{table_name: string}>(
            MISSING_LINK_INDEX_SQL,
          );
          result.missingIndexes = missing.rows.map(r => r.table_name);
        });
      } catch (error) {
        result.error = error instanceof Error ? error.message : String(error);
      }
    }
    deps.log(describe(result, options.dryRun));
    results.push(result);
  }

  const failures = results.filter(r => isFailure(r, options.dryRun)).length;
  deps.log(
    failures === 0
      ? `Done: ${results.length} tenant database(s) OK`
      : `Done: ${failures} of ${results.length} tenant database(s) FAILED`,
  );
  return results;
}

function describe(result: TenantResult, dryRun: boolean): string {
  const {tenant} = result;
  const label = `${tenant.database_name} (${tenant.tenant_code}, ${tenant.status})`;
  if (result.error) return `FAIL ${label}: ${result.error}`;

  const verb = dryRun ? 'pending' : 'applied';
  const migrations =
    result.applied.length === 0
      ? 'up to date'
      : `${verb} ${result.applied.join(', ')}`;
  if (result.missingIndexes.length === 0) {
    return `OK   ${label}: ${migrations}; account-link index present`;
  }
  const missing = `no unique account-link index on ${result.missingIndexes.join(', ')}`;
  return dryRun
    ? `INFO ${label}: ${migrations}; ${missing} yet`
    : `FAIL ${label}: ${migrations}; ${missing}`;
}

const productionDeps: RolloutDeps = {
  listTenants: () =>
    withProvisioningClient(async client => {
      const {rows} = await client.query<Tenant>(
        `SELECT tenant_code, tenant_name, database_name, status
           FROM tenants
          ORDER BY created_at, database_name`,
      );
      return rows;
    }),
  withTenantClient: (databaseName, fn) =>
    withProvisioningClient(fn, databaseName),
  migrate: async (client, dryRun) => {
    // Same settings as createTenant and `npm run migrate:tenant`.
    const run = await runner({
      dbClient: client,
      dir: TENANT_MIGRATIONS_DIR,
      direction: 'up',
      migrationsTable: 'pgmigrations',
      checkOrder: false,
      dryRun,
      log: () => {},
    });
    return run.map(m => m.name);
  },
  log: line => console.log(line),
};

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const results = await migrateTenants(options, productionDeps);
  if (results.some(r => isFailure(r, options.dryRun))) process.exitCode = 1;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
