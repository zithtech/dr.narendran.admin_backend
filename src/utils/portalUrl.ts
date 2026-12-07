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
 * Resolves the application base URL dynamically by environment:
 * - When opened locally (`localhost` / `127.0.0.1`), always uses the localhost origin.
 * - When opened in a live/deployed environment (`https://...`), uses the live origin.
 * - When called without browser headers/origin, uses NODE_ENV-aware env fallbacks.
 */
export function resolveAppBaseUrl(context?: PortalUrlContext): string {
  const explicitBaseUrl = normalizeHttpOrigin(context?.portalBaseUrl);
  const requestOrigin = normalizeHttpOrigin(context?.requestOrigin);
  const activeOrigin = explicitBaseUrl || requestOrigin;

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
