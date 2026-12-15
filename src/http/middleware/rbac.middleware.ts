import type { Request, RequestHandler } from 'express';
import jwt from 'jsonwebtoken';

import { env } from '@/config/env.js';
import { ForbiddenError, UnauthorizedError } from '@/http/errors.js';
import { verifyAccessToken } from '@/modules/auth/tokens.js';
import { rbacService, type RbacAction } from '@/modules/rbac/rbac.service.js';
import * as usersRepository from '@/modules/users/users.repository.js';

function extractToken(req: Request): string {
  const header = req.headers.authorization;
  const queryToken = req.query['token'];

  if (typeof queryToken === 'string' && queryToken.length > 0) {
    return queryToken;
  }

  if (typeof header !== 'string' || header.length === 0) {
    throw new UnauthorizedError('Authentication required.');
  }

  const [scheme, token] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    throw new UnauthorizedError('Invalid authorization header.');
  }

  return token;
}

async function resolveAuthenticatedUser(req: Request): Promise<NonNullable<Request['user']>> {
  if (req.user) {
    return req.user;
  }

  const token = extractToken(req);

  try {
    const payload = verifyAccessToken(token);
    const current = await usersRepository.findAuthContextById(payload.sub);
    if (current === null) {
      throw new UnauthorizedError('Your session is no longer valid.');
    }
    if (current.tokenVersion !== payload.tokenVersion) {
      throw new UnauthorizedError('Your session has been revoked. Please log in again.');
    }
    const resolved: NonNullable<Request['user']> = {
      id: current.id,
      email: current.email,
      role: current.role,
      ...(current.rbacRole ? { rbacRole: current.rbacRole } : {}),
    };
    req.user = resolved;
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
      };

      if (
        decoded &&
        typeof decoded === 'object' &&
        decoded.isClientPortal === true &&
        typeof decoded.id === 'string' &&
        typeof decoded.role === 'string'
      ) {
        const current = await usersRepository.findClientPortalAuthContextById(decoded.id);
        if (!current) {
          throw new UnauthorizedError('Your session is no longer valid.');
        }
        const resolved: NonNullable<Request['user']> = {
          id: current.id,
          email: current.email,
          role: current.role,
          ...(current.rbacRole ? { rbacRole: current.rbacRole } : {}),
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
 * Dynamic RBAC guard matching the user's configured role permissions in `rbac_role_permissions`.
 */
export function requirePermission(
  moduleSlug: string,
  action: RbacAction,
  alternateSlugs?: string[]
): RequestHandler {
  return (req, _res, next) => {
    void (async () => {
      try {
        const user = await resolveAuthenticatedUser(req);
        const roleName = user.rbacRole || user.role;
        const allowed = await rbacService.hasPermission(
          roleName,
          moduleSlug,
          action,
          alternateSlugs
        );

        if (!allowed) {
          throw new ForbiddenError(
            `You do not have ${action} permission for ${moduleSlug}.`
          );
        }

        next();
      } catch (error) {
        next(error);
      }
    })();
  };
}

/**
 * Enforces dynamic RBAC permissions consistently for all roles, including patients.
 */
export function requirePermissionOrPatient(
  moduleSlug: string,
  action: RbacAction,
  alternateSlugs?: string[]
): RequestHandler {
  return requirePermission(moduleSlug, action, alternateSlugs);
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
        const roleName = user.rbacRole || user.role;
        for (const [moduleSlug, action] of grants) {
          if (await rbacService.hasPermission(roleName, moduleSlug, action)) {
            next();
            return;
          }
        }
        const wanted = grants.map(([m, a]) => `${a} on ${m}`).join(' or ');
        throw new ForbiddenError(`You need ${wanted} permission.`);
      } catch (error) {
        next(error);
      }
    })();
  };
}
