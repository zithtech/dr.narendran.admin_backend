import type {Request, RequestHandler} from 'express';
import jwt from 'jsonwebtoken';

import {env} from '@/config/env.js';
import {
  getTenantScope,
  runWithTenantScope,
  type TenantScope,
  tenantScopeFromToken,
} from '@/db/tenantContext.js';
import {ForbiddenError, UnauthorizedError} from '@/http/errors.js';
import {isCurrentPasswordVersion} from '@/modules/auth/passwordVersion.js';
import {verifyAccessToken} from '@/modules/auth/tokens.js';
import {
  type PermissionCheckOptions,
  type RbacAction,
  rbacService,
} from '@/modules/rbac/rbac.service.js';
import * as usersRepository from '@/modules/users/users.repository.js';

/** Authorization header only - see extractBearerToken in authenticate.ts. */
function extractToken(req: Request): string {
  const header = req.headers.authorization;

  if (typeof header !== 'string' || header.length === 0) {
    throw new UnauthorizedError('Authentication required.');
  }

  const [scheme, token] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    throw new UnauthorizedError('Invalid authorization header.');
  }

  return token;
}

/** The request's RLS scope: set by the auth middleware from the verified token. */
function scopeOf(req: Request): TenantScope {
  return (
    req.tenantScope ??
    getTenantScope() ?? {tenantId: null, isMasterAdmin: false}
  );
}

async function resolveAuthenticatedUser(
  req: Request,
): Promise<NonNullable<Request['user']>> {
  if (req.user) {
    return req.user;
  }

  const token = extractToken(req);

  try {
    const payload = verifyAccessToken(token);
    const scope = tenantScopeFromToken(payload);
    const current = await runWithTenantScope(scope, () =>
      usersRepository.findAuthContextById(payload.sub),
    );
    if (current === null) {
      throw new UnauthorizedError('Your session is no longer valid.');
    }
    if (current.tokenVersion !== payload.tokenVersion) {
      throw new UnauthorizedError(
        'Your session has been revoked. Please log in again.',
      );
    }
    const resolved: NonNullable<Request['user']> = {
      id: current.id,
      email: current.email,
      role: current.role,
      ...(current.rbacRole ? {rbacRole: current.rbacRole} : {}),
    };
    req.user = resolved;
    req.tenantScope = scope;
    return resolved;
  } catch (err) {
    // Support Client Portal JWT tokens issued by client_portals.service.ts
    try {
      const decoded = jwt.verify(token, env.JWT_SECRET, {
        algorithms: ['HS256'],
      }) as jwt.JwtPayload & {
        id?: unknown;
        role?: unknown;
        email?: unknown;
        isClientPortal?: unknown;
        pv?: unknown;
      };

      if (
        decoded &&
        typeof decoded === 'object' &&
        decoded.isClientPortal === true &&
        typeof decoded.id === 'string' &&
        typeof decoded.role === 'string'
      ) {
        // Client-portal tokens carry no tenant: confine them to the home tenant
        // and resolve ONLY against client_portals (restricted identity, never admin).
        const portalScope = tenantScopeFromToken({
          tenantId: null,
          role: 'client-portal',
        });
        const current = await runWithTenantScope(portalScope, () =>
          usersRepository.findClientPortalAuthContextById(decoded.id as string),
        );
        // Also ends sessions from before the last password change.
        if (
          !current ||
          !isCurrentPasswordVersion(decoded.pv, current.passwordVersion)
        ) {
          throw new UnauthorizedError('Your session is no longer valid.');
        }
        req.tenantScope = portalScope;
        const resolved: NonNullable<Request['user']> = {
          id: current.id,
          email: current.email,
          role: current.role,
          ...(current.rbacRole ? {rbacRole: current.rbacRole} : {}),
        };
        req.user = resolved;
        return resolved;
      }
    } catch (portalErr) {
      if (portalErr instanceof UnauthorizedError) {
        throw portalErr;
      }
    }

    throw err;
  }
}

/**
 * A patient's module rights (its Default Package) exist for the patient's own
 * self-service routes, which limit every request to the patient's own records.
 * Staff routes on the same modules (the medical-records register, the patient
 * list, every appointment) do not, so a patient login never passes a staff guard.
 */
function refusePatientLogin(user: {role?: string}): void {
  if ((user.role ?? '').toLowerCase() === 'patient') {
    throw new ForbiddenError('This feature is for staff accounts only.');
  }
}

/**
 * Staff guard: the user's role must hold the permission in Roles & Permissions.
 * Patient logins are always refused; routes a patient may use take
 * requirePermissionOrPatient and scope each request to the patient's own records.
 */
export function requirePermission(
  moduleSlug: string,
  action: RbacAction,
  alternateSlugs?: string[],
  options?: PermissionCheckOptions,
): RequestHandler {
  return permissionGuard(moduleSlug, action, alternateSlugs, false, options);
}

function permissionGuard(
  moduleSlug: string,
  action: RbacAction,
  alternateSlugs: string[] | undefined,
  allowPatients: boolean,
  options: PermissionCheckOptions = {},
): RequestHandler {
  return (req, _res, next) => {
    void (async () => {
      try {
        const user = await resolveAuthenticatedUser(req);
        if (!allowPatients) refusePatientLogin(user);
        const roleName = user.rbacRole || user.role;
        const allowed = await runWithTenantScope(scopeOf(req), () =>
          rbacService.hasPermission(
            roleName,
            moduleSlug,
            action,
            alternateSlugs,
            options,
          ),
        );

        if (!allowed) {
          throw new ForbiddenError(
            `You do not have ${action} permission for ${moduleSlug}.`,
          );
        }

        runWithTenantScope(scopeOf(req), () => next());
      } catch (error) {
        next(error);
      }
    })();
  };
}

/**
 * Guard for routes patients use too: staff and patients alike need the permission
 * (a patient's comes from the Patient Default Package). The route's handler must
 * limit a patient to their own records, taking the patient from the session.
 */
export function requirePermissionOrPatient(
  moduleSlug: string,
  action: RbacAction,
  alternateSlugs?: string[],
  options?: PermissionCheckOptions,
): RequestHandler {
  return permissionGuard(moduleSlug, action, alternateSlugs, true, options);
}

/**
 * Passes when the role holds ANY of the listed grants, each checked on its own
 * module. Unlike `requirePermission`'s alternate slugs (used only when the
 * primary module has no grant at all), a configured row on one module here
 * never blocks a grant on another. For endpoints that genuinely belong to two
 * modules, such as the medicine Excel import offered by both Pharmacy and
 * Medicine Inventory.
 */
export function requireAnyPermission(
  grants: readonly (readonly [moduleSlug: string, action: RbacAction])[],
): RequestHandler {
  return (req, _res, next) => {
    void (async () => {
      try {
        const user = await resolveAuthenticatedUser(req);
        refusePatientLogin(user);
        const roleName = user.rbacRole || user.role;
        const allowed = await runWithTenantScope(scopeOf(req), async () => {
          for (const [moduleSlug, action] of grants) {
            if (await rbacService.hasPermission(roleName, moduleSlug, action)) {
              return true;
            }
          }
          return false;
        });
        if (allowed) {
          runWithTenantScope(scopeOf(req), () => next());
          return;
        }
        const wanted = grants.map(([m, a]) => `${a} on ${m}`).join(' or ');
        throw new ForbiddenError(`You need ${wanted} permission.`);
      } catch (error) {
        next(error);
      }
    })();
  };
}
