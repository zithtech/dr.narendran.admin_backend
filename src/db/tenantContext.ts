import {AsyncLocalStorage} from 'node:async_hooks';

/**
 * Per-request tenant scope for Postgres row-level security.
 *
 * The tenant comes ONLY from the verified access token (the `tid` claim), set by
 * the auth middleware - never from the request body, query or headers. Every
 * pooled connection handed out while a context is active gets
 * `app.current_tenant_id` / `app.is_master_admin` applied before use (see
 * `installTenantScope` in pool.ts), which is what the RLS policies from migration
 * 1803100000000 filter on.
 *
 * No context (public routes, startup, background jobs) means an empty
 * `app.current_tenant_id`, which the policies resolve to the primary tenant.
 */
export interface TenantScope {
  /** Tenant UUID from the token, or null when the token carries none. */
  tenantId: string | null;
  /** Master (platform) admin: the policies let it see every tenant's rows. */
  isMasterAdmin: boolean;
}

const storage = new AsyncLocalStorage<TenantScope>();

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isTenantId(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Runs `fn` (and everything it awaits or schedules) inside the given tenant scope. */
export function runWithTenantScope<T>(scope: TenantScope, fn: () => T): T {
  return storage.run(
    {
      tenantId: isTenantId(scope.tenantId) ? scope.tenantId : null,
      isMasterAdmin: scope.isMasterAdmin === true,
    },
    fn,
  );
}

/**
 * The scope a verified access token grants. `master-admin` tokens get the
 * cross-tenant bypass; everyone else is confined to the token's `tid`.
 */
export function tenantScopeFromToken(payload: {
  tenantId?: string | null | undefined;
  role: string;
}): TenantScope {
  return {
    tenantId: isTenantId(payload.tenantId) ? payload.tenantId : null,
    isMasterAdmin: payload.role === 'master-admin',
  };
}

export function getTenantScope(): TenantScope | undefined {
  return storage.getStore();
}

/** The values written to the Postgres session for the current scope. */
export function tenantSettingsFor(scope: TenantScope | undefined): {
  tenantId: string;
  isMasterAdmin: 'true' | 'false';
} {
  return {
    tenantId: scope?.tenantId ?? '',
    isMasterAdmin: scope?.isMasterAdmin ? 'true' : 'false',
  };
}
