import jwt from 'jsonwebtoken';

import { env } from '@/config/env.js';
import { isTenantId } from '@/db/tenantContext.js';
import { UnauthorizedError } from '@/http/errors.js';
import {
  MASTER_ADMIN_ROLE,
  USER_ROLES,
  type UserRole,
} from '@/modules/users/users.types.js';

/**
 * Access token signing and verification.
 *
 * Deliberately the only module that touches `jsonwebtoken`, so the token
 * format can change (opaque tokens, asymmetric keys, a refresh flow) without
 * that leaking into services or middleware.
 */

const ISSUER = 'drnarendran-api';
const TOKEN_ROLES = [...USER_ROLES, MASTER_ADMIN_ROLE] as const;

export type TokenRole = UserRole | typeof MASTER_ADMIN_ROLE;

export interface AccessTokenPayload {
  /** User id. `sub` is the registered JWT claim for subject. */
  sub: string;
  email: string;
  role: TokenRole;
  /**
   * The user's `token_version` at signing time. `requireAuth` compares this
   * against the current stored value and rejects the token if it has moved on,
   * which is what makes revocation possible for an otherwise stateless JWT.
   */
  tokenVersion: number;
  /**
   * The tenant this session belongs to (claim `tid`). It is the ONLY source of
   * tenant scope for row-level security: requests never choose their tenant via
   * body, query or headers. Absent on tokens issued before this claim existed;
   * those resolve to the primary tenant.
   */
  tenantId?: string | null | undefined;
  /** When the token expires, in epoch seconds. Set on verified tokens. */
  expiresAt?: number | undefined;
}

export interface SignAccessTokenOptions {
  /** Overrides JWT_EXPIRES_IN, e.g. env.WEB_SESSION_EXPIRES_IN for browser logins. */
  expiresIn?: string;
}

export function signAccessToken(
  payload: AccessTokenPayload,
  options: SignAccessTokenOptions = {},
): string {
  return jwt.sign(
    {
      email: payload.email,
      role: payload.role,
      tv: payload.tokenVersion,
      ...(isTenantId(payload.tenantId) ? { tid: payload.tenantId } : {}),
    },
    env.JWT_SECRET,
    {
      subject: payload.sub,
      issuer: ISSUER,
      /* @types/jsonwebtoken types this as a template-literal `ms` string
         (e.g. "7d"). The env value is a validated non-empty string, so the
         cast narrows `string` to that union rather than asserting anything.
         NonNullable is needed because exactOptionalPropertyTypes makes the
         bare property type include `undefined`, which the overload rejects. */
      expiresIn: (options.expiresIn ?? env.JWT_EXPIRES_IN) as NonNullable<
        jwt.SignOptions['expiresIn']
      >,
      algorithm: 'HS256',
    },
  );
}

/**
 * Verifies a token and returns its payload.
 *
 * EVERY failure mode throws `UnauthorizedError` (401) - expired, tampered,
 * wrong issuer, malformed, wrong algorithm. The mobile apps treat 401 as
 * "session dead, log out" and have no recovery path for a 403, so returning
 * anything else here would strand the app holding a token it can never use.
 */
export function verifyAccessToken(token: string): AccessTokenPayload {
  let decoded: unknown;

  try {
    decoded = jwt.verify(token, env.JWT_SECRET, {
      issuer: ISSUER,
      /* Pinning the algorithm is what prevents the classic `alg: "none"` and
         RS256->HS256 confusion attacks. Without it, the token itself gets to
         choose how it is verified. */
      algorithms: ['HS256'],
    });
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      throw new UnauthorizedError('Your session has expired.', { cause: error });
    }
    throw new UnauthorizedError('Invalid authentication token.', {
      cause: error,
    });
  }

  /* jwt.verify returns `string | JwtPayload`; validate the shape rather than
     trusting it, since a token signed with an older payload format would
     otherwise produce `undefined` fields downstream. */
  if (
    typeof decoded !== 'object' ||
    decoded === null ||
    typeof (decoded as jwt.JwtPayload).sub !== 'string' ||
    /* Session tokens carry no audience. A token that has one (a media token,
       see signMediaToken) is for its own narrow use and is never a session. */
    (decoded as jwt.JwtPayload).aud !== undefined
  ) {
    throw new UnauthorizedError('Invalid authentication token.');
  }

  return accessPayloadOf(decoded);
}

function accessPayloadOf(decoded: jwt.JwtPayload): AccessTokenPayload {
  const payload = decoded as jwt.JwtPayload & {
    email?: unknown;
    role?: unknown;
    tv?: unknown;
    tid?: unknown;
  };

  if (
    typeof payload.email !== 'string' ||
    typeof payload.role !== 'string' ||
    !(TOKEN_ROLES as readonly string[]).includes(payload.role) ||
    typeof payload.tv !== 'number' ||
    (payload.tid !== undefined && !isTenantId(payload.tid))
  ) {
    throw new UnauthorizedError('Invalid authentication token.');
  }

  return {
    sub: payload.sub!,
    email: payload.email,
    role: payload.role as TokenRole,
    tokenVersion: payload.tv,
    ...(isTenantId(payload.tid) ? { tenantId: payload.tid } : {}),
    ...(typeof payload.exp === 'number' ? { expiresAt: payload.exp } : {}),
  };
}

/*
 * Media tokens.
 *
 * Browsers load images by URL (<img src>), which cannot carry an Authorization
 * header, so the media proxy accepts a token in `?token=`. A URL is kept by
 * access logs, proxies and browser history, so that token must not be the
 * session token: it is a separate one, valid for MEDIA_TOKEN_TTL_SECONDS, only
 * on the media routes (requireMediaAuth), where it opens photos and logos but no
 * medical file. It is not tied to one image. Its audience keeps it out of
 * verifyAccessToken, and so out of every other route and the socket.
 *
 * The account is read again on every use, so the token stops working when the
 * account is deleted or switched off, when a `users` row's token_version moves
 * on, and when a partner portal password changes (`passwordVersion`). A password
 * change on a user_accounts login does NOT end it: that table has no
 * token_version, so the session itself carries on too.
 */

const MEDIA_AUDIENCE = 'drnarendran-media';
export const MEDIA_TOKEN_TTL_SECONDS = 15 * 60;

/** The session a media token stands for: a staff/doctor/patient login, or a partner portal login. */
export type MediaTokenSubject =
  | ({ kind: 'user' } & AccessTokenPayload)
  | { kind: 'client-portal'; sub: string; passwordVersion: string };

export function signMediaToken(subject: MediaTokenSubject): string {
  const claims =
    subject.kind === 'user'
      ? {
          kind: 'user',
          email: subject.email,
          role: subject.role,
          tv: subject.tokenVersion,
          ...(isTenantId(subject.tenantId) ? { tid: subject.tenantId } : {}),
        }
      : { kind: 'client-portal', pv: subject.passwordVersion };
  return jwt.sign(claims, env.JWT_SECRET, {
    subject: subject.sub,
    issuer: ISSUER,
    audience: MEDIA_AUDIENCE,
    expiresIn: MEDIA_TOKEN_TTL_SECONDS,
    algorithm: 'HS256',
  });
}

/** Verifies a media token. Every failure, a session token included, is a 401. */
export function verifyMediaToken(token: string): MediaTokenSubject {
  let decoded: unknown;
  try {
    decoded = jwt.verify(token, env.JWT_SECRET, {
      issuer: ISSUER,
      audience: MEDIA_AUDIENCE,
      algorithms: ['HS256'],
    });
  } catch (error) {
    throw new UnauthorizedError('This media link has expired. Reload the page.', { cause: error });
  }
  if (typeof decoded !== 'object' || decoded === null) {
    throw new UnauthorizedError('Invalid media token.');
  }
  const claims = decoded as jwt.JwtPayload & { kind?: unknown; pv?: unknown };
  if (typeof claims.sub !== 'string') throw new UnauthorizedError('Invalid media token.');
  if (claims.kind === 'client-portal' && typeof claims.pv === 'string') {
    return { kind: 'client-portal', sub: claims.sub, passwordVersion: claims.pv };
  }
  if (claims.kind === 'user') return { kind: 'user', ...accessPayloadOf(claims) };
  throw new UnauthorizedError('Invalid media token.');
}
