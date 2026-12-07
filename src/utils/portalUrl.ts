import type { Request } from 'express';

import { env } from '@/config/env.js';

export interface PortalUrlContext {
  requestOrigin?: string | undefined;
  portalBaseUrl?: string | undefined;
}

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);

/**
 * Normalizes an arbitrary URL/origin string into `scheme://host[:port]` if valid HTTP(S).
 */
export function normalizeHttpOrigin(value?: string | null): string | undefined {
  if (!value || typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function isLocalOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    return LOCAL_HOSTNAMES.has(host) || host.endsWith('.local');
  } catch {
    return false;
  }
}

/**
 * Extracts the browser origin (`Origin` or `Referer`) from an Express request.
 */
export function extractRequestOrigin(req: Pick<Request, 'headers'>): string | undefined {
  const originHeader = Array.isArray(req.headers.origin)
    ? req.headers.origin[0]
    : req.headers.origin;
  const fromOrigin = normalizeHttpOrigin(originHeader);
  if (fromOrigin) return fromOrigin;

  const refererHeader = Array.isArray(req.headers.referer)
    ? req.headers.referer[0]
    : req.headers.referer;
  return normalizeHttpOrigin(refererHeader);
}

/**
 * Origins that links (login, invitation, password-reset) may point to.
 * Only server configuration decides this: CLIENT_PORTAL_BASE_URL, CLIENT_APP_URL
 * and CORS_ORIGINS. Outside production, local origins (localhost etc.) are also
 * accepted so dev servers on any port keep working.
 */
export function isAllowedLinkOrigin(origin: string): boolean {
  const configured = [env.CLIENT_PORTAL_BASE_URL, env.CLIENT_APP_URL, ...env.CORS_ORIGIN_LIST]
    .map((value) => normalizeHttpOrigin(value))
    .filter((value): value is string => Boolean(value));
  if (configured.includes(origin)) return true;
  return !env.IS_PRODUCTION && isLocalOrigin(origin);
}

/**
 * Resolves the application base URL dynamically by environment:
 * - A caller-supplied `portalBaseUrl` or the request's browser origin is used only
 *   when it is on the configured allowlist (see `isAllowedLinkOrigin`). Anything
 *   else is ignored, so a request cannot make emailed links (which carry reset or
 *   portal tokens) point at a foreign website.
 * - When opened locally (`localhost` / `127.0.0.1`), uses the localhost origin.
 * - Otherwise uses NODE_ENV-aware env fallbacks.
 */
export function resolveAppBaseUrl(context?: PortalUrlContext): string {
  const candidates = [
    normalizeHttpOrigin(context?.portalBaseUrl),
    normalizeHttpOrigin(context?.requestOrigin),
  ];
  const activeOrigin = candidates.find(
    (origin): origin is string => Boolean(origin) && isAllowedLinkOrigin(origin as string),
  );

  if (activeOrigin) {
    return activeOrigin;
  }

  const envPortalUrl = normalizeHttpOrigin(env.CLIENT_PORTAL_BASE_URL);
  const envAppUrl = normalizeHttpOrigin(env.CLIENT_APP_URL);
  const corsOrigins = env.CORS_ORIGIN_LIST
    .map((origin) => normalizeHttpOrigin(origin))
    .filter((origin): origin is string => Boolean(origin));

  const nonLocalCors = corsOrigins.find((origin) => !isLocalOrigin(origin));
  const localCors = corsOrigins.find((origin) => isLocalOrigin(origin));

  if (env.IS_PRODUCTION) {
    if (envPortalUrl && !isLocalOrigin(envPortalUrl)) return envPortalUrl;
    if (envAppUrl && !isLocalOrigin(envAppUrl)) return envAppUrl;
    if (nonLocalCors) return nonLocalCors;
    return envPortalUrl || envAppUrl || corsOrigins[0] || 'http://localhost:5173';
  }

  // Local / non-production environment without active request origin
  if (envPortalUrl && isLocalOrigin(envPortalUrl)) return envPortalUrl;
  if (envAppUrl && isLocalOrigin(envAppUrl)) return envAppUrl;
  if (localCors) return localCors;

  return envPortalUrl || envAppUrl || nonLocalCors || 'http://localhost:5173';
}

export function resolveClientPortalBaseUrl(context?: PortalUrlContext): string {
  return resolveAppBaseUrl(context);
}

export function buildClientPortalLoginUrl(
  portalToken?: string,
  context?: PortalUrlContext,
): string {
  const baseUrl = resolveClientPortalBaseUrl(context);
  if (portalToken) {
    return `${baseUrl}/client/login?portal_token=${encodeURIComponent(portalToken)}`;
  }
  return `${baseUrl}/client/login`;
}
