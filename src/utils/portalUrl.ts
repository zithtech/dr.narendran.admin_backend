import type { Request } from 'express';

import { env } from '@/config/env.js';

export interface PortalUrlContext {
  requestOrigin?: string | undefined;
  portalBaseUrl?: string | undefined;
  requestHostOrigin?: string | undefined;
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
function firstHeaderToken(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const first = raw.split(',')[0]?.trim();
  return first || undefined;
}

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
 * Extracts the server host origin from trusted proxy headers (`X-Forwarded-Host`
 * / `X-Forwarded-Proto` when `TRUST_PROXY_HOPS > 0`) or falls back to `Host`.
 */
export function extractRequestHostOrigin(
  req: Pick<Request, 'headers'> & { protocol?: string },
): string | undefined {
  const trustedProxy = env.TRUST_PROXY_HOPS > 0;
  const host =
    (trustedProxy ? firstHeaderToken(req.headers['x-forwarded-host']) : undefined) ||
    firstHeaderToken(req.headers.host);
  if (!host) return undefined;

  const forwardedProto = trustedProxy
    ? firstHeaderToken(req.headers['x-forwarded-proto'])?.toLowerCase()
    : undefined;
  const hostNameOnly = host.replace(/^\[|\]$/g, '').split(':')[0]?.toLowerCase() ?? '';
  const isLocalHost =
    hostNameOnly === 'localhost' ||
    hostNameOnly === '127.0.0.1' ||
    hostNameOnly === '::1' ||
    hostNameOnly.endsWith('.localhost');

  const proto =
    forwardedProto === 'http' || forwardedProto === 'https'
      ? forwardedProto
      : req.protocol === 'https'
        ? 'https'
        : isLocalHost
          ? 'http'
          : 'https';

  return normalizeHttpOrigin(`${proto}://${host}`);
}

export function extractRequestUrlContext(
  req: Pick<Request, 'headers'> & { protocol?: string },
): PortalUrlContext {
  return {
    requestOrigin: extractRequestOrigin(req),
    requestHostOrigin: extractRequestHostOrigin(req),
  };
}

/**
 * Origins that links (login, invitation, password-reset) may point to.
 * Only server configuration decides this: CLIENT_PORTAL_BASE_URL, CLIENT_APP_URL
 * and CORS_ORIGINS. Outside production, local origins (localhost etc.) are also
 * accepted so dev servers on any port keep working.
 */
function getConfiguredOrigins(): string[] {
  return [
    env.PROD_APP_URL,
    env.CLIENT_PORTAL_BASE_URL,
    env.CLIENT_APP_URL,
    env.APP_URL,
    env.FRONTEND_URL,
    env.HMS_PORTAL_URL,
    env.LOCAL_APP_URL,
    ...env.CORS_ORIGIN_LIST,
  ]
    .map((value) => normalizeHttpOrigin(value))
    .filter((value): value is string => Boolean(value));
}

function isSameTrustedProxyOrigin(origin: string, context?: PortalUrlContext): boolean {
  if (env.TRUST_PROXY_HOPS <= 0) return false;
  const trustedHostOrigin = normalizeHttpOrigin(context?.requestHostOrigin);
  return Boolean(trustedHostOrigin && trustedHostOrigin === origin);
}

export function isAllowedLinkOrigin(origin: string, context?: PortalUrlContext): boolean {
  const configured = getConfiguredOrigins();
  if (configured.includes(origin)) return true;
  if (isSameTrustedProxyOrigin(origin, context)) return true;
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
    (origin): origin is string => Boolean(origin) && isAllowedLinkOrigin(origin as string, context),
  );

  if (activeOrigin) {
    return activeOrigin;
  }

  const configuredUrls = [
    normalizeHttpOrigin(env.PROD_APP_URL),
    normalizeHttpOrigin(env.CLIENT_PORTAL_BASE_URL),
    normalizeHttpOrigin(env.CLIENT_APP_URL),
    normalizeHttpOrigin(env.APP_URL),
    normalizeHttpOrigin(env.FRONTEND_URL),
    normalizeHttpOrigin(env.HMS_PORTAL_URL),
  ].filter((value): value is string => Boolean(value));

  const envLocalUrl = normalizeHttpOrigin(env.LOCAL_APP_URL);
  const corsOrigins = env.CORS_ORIGIN_LIST
    .map((origin) => normalizeHttpOrigin(origin))
    .filter((origin): origin is string => Boolean(origin));

  const nonLocalConfigured = configuredUrls.find((origin) => !isLocalOrigin(origin));
  const localConfigured =
    (envLocalUrl && isLocalOrigin(envLocalUrl) ? envLocalUrl : undefined) ||
    configuredUrls.find((origin) => isLocalOrigin(origin));

  const nonLocalCors = corsOrigins.find((origin) => !isLocalOrigin(origin));
  const localCors = corsOrigins.find((origin) => isLocalOrigin(origin));

  const requestHostOrigin = normalizeHttpOrigin(context?.requestHostOrigin);
  const isLiveRuntime =
    env.IS_PRODUCTION || Boolean(requestHostOrigin && !isLocalOrigin(requestHostOrigin));

  if (isLiveRuntime) {
    if (nonLocalConfigured) return nonLocalConfigured;
    if (nonLocalCors) return nonLocalCors;
    if (env.TRUST_PROXY_HOPS > 0 && requestHostOrigin && !isLocalOrigin(requestHostOrigin)) {
      return requestHostOrigin;
    }
    return localConfigured || envLocalUrl || corsOrigins[0] || 'http://localhost:5173';
  }

  // Local / non-production environment without active request origin
  if (localConfigured) return localConfigured;
  if (localCors) return localCors;

  return nonLocalConfigured || nonLocalCors || envLocalUrl || 'http://localhost:5173';
}

/**
 * Base URL for links sent by email that carry a secret, such as a password-reset
 * token. Only an origin the server is configured with is used: the browser's Origin
 * when it is on the allowlist (see `isAllowedLinkOrigin`), otherwise the configured
 * app URL. Host and X-Forwarded-Host are never used here, even behind a trusted
 * proxy: a client can often set them, and the emailed token would then point at a
 * site of the client's choosing.
 */
export function resolveEmailLinkBaseUrl(context?: PortalUrlContext): string {
  return resolveAppBaseUrl({ requestOrigin: context?.requestOrigin });
}

/**
 * Base URL for Client Portal links sent by email that carry a secret (the client
 * password-reset token). Same rule as resolveEmailLinkBaseUrl, except that when the
 * browser's Origin is not usable, CLIENT_PORTAL_BASE_URL wins over the admin app URL,
 * for a Client Portal that is served from its own domain.
 */
export function resolveClientPortalEmailLinkBaseUrl(context?: PortalUrlContext): string {
  const requestOrigin = normalizeHttpOrigin(context?.requestOrigin);
  if (requestOrigin && isAllowedLinkOrigin(requestOrigin)) {
    return requestOrigin;
  }
  const configured = normalizeHttpOrigin(env.CLIENT_PORTAL_BASE_URL);
  if (configured) {
    return configured;
  }
  return resolveAppBaseUrl({});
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
