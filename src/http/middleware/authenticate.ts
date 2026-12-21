import type {NextFunction, Request, RequestHandler} from 'express';
import jwt from 'jsonwebtoken';

import {env} from '@/config/env.js';
import {runWithTenantScope, tenantScopeFromToken} from '@/db/tenantContext.js';
import {ForbiddenError, UnauthorizedError} from '@/http/errors.js';
import {isCurrentPasswordVersion} from '@/modules/auth/passwordVersion.js';
import {
  type AccessTokenPayload,
  verifyAccessToken,
  verifyMediaToken,
} from '@/modules/auth/tokens.js';
import * as usersRepository from '@/modules/users/users.repository.js';
import type {AuthRole, UserRole} from '@/modules/users/users.types.js';

/**
 * Authentication and authorization guards.
 *
 * The 401/403 split matters to the clients: a 401 makes both apps clear the
 * Keychain and bounce to Login, a 403 shows "you do not have permission" and
 * keeps the session. Use 401 only for "we do not know who you are", 403 for
 * "we know, and you may not".
 */

/**
 * Reads the access token from the Authorization header ONLY. A token in the
 * query string ends up in access logs, proxy logs and browser history, so
 * `?token=` is deliberately not accepted.
 */
function extractBearerToken(req: Request): string {
  const header = req.headers.authorization;

  if (typeof header !== 'string' || header.length === 0) {
    throw new UnauthorizedError('Authentication required.');
  }

  const [scheme, token] = header.split(' ');

  if (
    scheme?.toLowerCase() !== 'bearer' ||
    token === undefined ||
    token === ''
  ) {
    throw new UnauthorizedError('Invalid authorization header.');
  }

  return token;
}

/**
 * Requires a valid, non-revoked access token. Populates `req.user`.
 *
 * Two checks, in order:
 *  1. The signature/expiry/issuer are valid (pure crypto, no I/O).
 *  2. The token has not been revoked, and the account still exists.
 *
 * Step 2 is a primary-key lookup on every authenticated request. That is the
 * deliberate cost of revocable tokens: without it a leaked token stays valid
 * for its full 7-day lifetime and deleting an account leaves its sessions
 * working. Role and email are re-read from the database rather than trusted
 * from the token, so a demotion takes effect immediately instead of at the
 * next login.
 */
export const requireAuth: RequestHandler = (req, _res, next) => {
  void (async () => {
    try {
      const token = extractBearerToken(req);

      try {
        await signInWithAccessToken(req, verifyAccessToken(token), next);
        return;
      } catch (authErr) {
        // Support Client Portal JWT tokens issued by client_portals.service.ts
        try {
          const decoded = jwt.verify(token, env.JWT_SECRET, {
            algorithms: ['HS256'],
          }) as jwt.JwtPayload & {
            id?: unknown;
            role?: unknown;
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
            await signInClientPortal(req, decoded.id, decoded.pv, next);
            return;
          }
        } catch (portalErr) {
          if (portalErr instanceof UnauthorizedError) {
            throw portalErr;
          }
        }

        throw authErr;
      }
    } catch (error) {
      next(error);
    }
  })();
};

/**
 * Checks a verified staff/doctor/patient session against the database and
 * runs the rest of the chain as that user.
 */
async function signInWithAccessToken(
  req: Request,
  payload: AccessTokenPayload,
  next: NextFunction,
): Promise<void> {
  const scope = tenantScopeFromToken(payload);
  req.tenantScope = scope;

  /* The account lookup and the whole downstream handler chain run with the
     token's tenant applied to every pooled connection (row-level security). */
  await runWithTenantScope(scope, async () => {
    const current = await usersRepository.findAuthContextById(
      payload.sub,
      payload.role,
    );

    /* Deleted (or never existed) - 401 so the app clears its stored token
       rather than retrying forever with a token for a dead account. */
    if (current === null) {
      throw new UnauthorizedError('Your session is no longer valid.');
    }

    if (current.tokenVersion !== payload.tokenVersion) {
      throw new UnauthorizedError(
        'Your session has been revoked. Please log in again.',
      );
    }

    req.user = {
      id: current.id,
      email: current.email,
      role: current.role,
      ...(current.rbacRole ? {rbacRole: current.rbacRole} : {}),
      ...(current.isMasterAdmin ? {isMasterAdmin: true} : {}),
    };
    req.authSession = {kind: 'user', ...payload};
    next();
  });
}

/** The same for a partner (client) portal session. */
async function signInClientPortal(
  req: Request,
  portalUserId: string,
  passwordVersion: unknown,
  next: NextFunction,
): Promise<void> {
  // Client-portal tokens carry no tenant: confine them to the home tenant
  // and resolve ONLY against client_portals (restricted identity, never admin).
  const portalScope = tenantScopeFromToken({
    tenantId: null,
    role: 'client-portal',
  });
  req.tenantScope = portalScope;
  await runWithTenantScope(portalScope, async () => {
    const current =
      await usersRepository.findClientPortalAuthContextById(portalUserId);
    // Gone, switched off, or the password was changed after this token was issued.
    if (
      !current?.passwordVersion ||
      !isCurrentPasswordVersion(passwordVersion, current.passwordVersion)
    ) {
      throw new UnauthorizedError('Your session is no longer valid.');
    }
    req.user = {
      id: current.id,
      email: current.email,
      role: current.role,
      ...(current.rbacRole ? {rbacRole: current.rbacRole} : {}),
    };
    req.authSession = {
      kind: 'client-portal',
      sub: current.id,
      passwordVersion: current.passwordVersion,
    };
    next();
  });
}

/**
 * `requireAuth` for media GET routes only (image proxies), which browsers load
 * through `<img src>` and links and so cannot send an Authorization header.
 *
 * Accepts the header as usual. Without one, takes a MEDIA token from `?token=`
 * (see signMediaToken): short-lived, valid only on these routes and only for
 * images, checked against the account on every use. A session token in the URL is refused, as everywhere else: a
 * URL is kept by logs and history. Request logging records the path without
 * the query string.
 *
 * The response is marked cross-origin readable so that, when the API is on a
 * different origin from the app, a failure still reaches the page as its real
 * status instead of being masked by helmet's same-origin CORP header.
 */
export const requireMediaAuth: RequestHandler = (req, res, next) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

  const header = req.headers.authorization;
  if (typeof header === 'string' && header.length > 0) {
    requireAuth(req, res, next);
    return;
  }

  void (async () => {
    try {
      const queryToken = req.query['token'];
      if (typeof queryToken !== 'string' || queryToken.length === 0) {
        throw new UnauthorizedError('Authentication required.');
      }
      const subject = verifyMediaToken(queryToken);
      // A URL is kept by logs and history, so its token opens images only (see proxyImage).
      req.isMediaUrlToken = true;
      if (subject.kind === 'client-portal') {
        await signInClientPortal(
          req,
          subject.sub,
          subject.passwordVersion,
          next,
        );
      } else {
        const {kind: _kind, ...payload} = subject;
        await signInWithAccessToken(req, payload, next);
      }
    } catch (error) {
      next(error);
    }
  })();
};

/**
 * Requires one of `roles`. Must be mounted AFTER `requireAuth`.
 *
 * The missing-`req.user` case is a 401 rather than a 403 because it can only
 * mean the route was wired without `requireAuth` - treating it as "forbidden"
 * would hide a routing bug behind a plausible-looking response.
 */
export function requireRole(...roles: readonly UserRole[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) {
      next(new UnauthorizedError('Authentication required.'));
      return;
    }

    if (!(roles as readonly AuthRole[]).includes(req.user.role)) {
      next(new ForbiddenError());
      return;
    }

    next();
  };
}

/**
 * Requires an active platform master-admin account (`master_admin_users`).
 * Regular tenant admins, doctors, and patients are rejected with 403.
 *
 * Only `isMasterAdmin` counts: requireAuth sets it solely after finding the
 * account ACTIVE in master_admin_users on this request. Role names do not:
 * tenant admins name their own RBAC roles, so a custom role called
 * "master-admin" must grant nothing at platform level.
 */
export const requireMasterAdmin: RequestHandler = (req, _res, next) => {
  if (!req.user) {
    next(new UnauthorizedError('Authentication required.'));
    return;
  }

  if (req.user.isMasterAdmin !== true) {
    next(new ForbiddenError('Master admin privileges required.'));
    return;
  }

  next();
};

/**
 * Allows the acting user to operate on their own record, or any of `roles`
 * to operate on anyone's. Used by PATCH/DELETE /users/:id, where a user may
 * edit themselves but only an admin may edit others.
 *
 * `paramName` is read from `req.params` (the raw value) rather than
 * `req.validated`, so the guard works regardless of middleware ordering.
 */
export function requireSelfOrRole(
  paramName: string,
  ...roles: readonly UserRole[]
): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) {
      next(new UnauthorizedError('Authentication required.'));
      return;
    }

    if ((roles as readonly AuthRole[]).includes(req.user.role)) {
      next();
      return;
    }

    if (req.params[paramName] === req.user.id) {
      next();
      return;
    }

    next(new ForbiddenError());
  };
}
