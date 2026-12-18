import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Settings a production server must have (see checkProduction in env.ts), with test
 * values, so the production cases do not depend on the developer's own .env file.
 */
const PRODUCTION_BASELINE: Record<string, string | undefined> = {
  JWT_SECRET: 'test-jwt-secret-0123456789abcdef0123456789abcdef',
  SYSTEM_EMAIL: 'noreply@hms.test',
  SYSTEM_APP_PASSWORD: 'test-mail-password',
  SYSTEM_HOST: 'smtp.hms.test',
  INTERNAL_SERVICE_SECRET: 'test-internal-secret-0123456789abcdef',
  S3_BUCKET_NAME: 'test-bucket',
  AWS_ACCESS_KEY_ID: 'test-access-key',
  AWS_SECRET_ACCESS_KEY: 'test-secret-key',
  R2_ACCOUNT_ID: undefined,
  R2_ACCESS_KEY_ID: undefined,
  R2_ENDPOINT: undefined,
  TRUST_PROXY_HOPS: '1',
};

async function loadPortalModules(envOverrides: Record<string, string>) {
  vi.resetModules();
  if (envOverrides['NODE_ENV'] === 'production') {
    for (const [key, value] of Object.entries(PRODUCTION_BASELINE)) {
      if (!(key in envOverrides)) vi.stubEnv(key, value);
    }
  }
  for (const [key, value] of Object.entries(envOverrides)) {
    // An empty value stands for "not set": APP_URL, for one, must be a URL when present.
    vi.stubEnv(key, value === '' ? undefined : value);
  }
  const portalUrl = await import('@/utils/portalUrl.js');
  const onboarding = await import('@/modules/onboarding/onboardingEmail.service.js');
  return { ...portalUrl, ...onboarding };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('Environment-based Reset Password URL generation', () => {
  it('uses active localhost origin when triggered from local environment', async () => {
    const { extractRequestUrlContext, resolveAppBaseUrl } = await loadPortalModules({
      NODE_ENV: 'development',
      APP_URL: '',
      PROD_APP_URL: 'https://hms.clinic.in',
      CLIENT_PORTAL_BASE_URL: '',
      CLIENT_APP_URL: '',
      CORS_ORIGINS: 'http://localhost:5173,https://hms.clinic.in',
    });

    const ctx = extractRequestUrlContext({
      headers: {
        origin: 'http://localhost:5173',
        host: 'localhost:5000',
      },
    });
    const resetUrl = `${resolveAppBaseUrl(ctx)}/reset-password?token=abc123`;
    expect(resetUrl).toBe('http://localhost:5173/reset-password?token=abc123');
  });

  it('uses live origin configured via APP_URL / PROD_APP_URL / FRONTEND_URL / HMS_PORTAL_URL instead of localhost', async () => {
    for (const envKey of ['APP_URL', 'PROD_APP_URL', 'FRONTEND_URL', 'HMS_PORTAL_URL'] as const) {
      const { extractRequestUrlContext, resolveAppBaseUrl, resolvePortalUrl } =
        await loadPortalModules({
          NODE_ENV: 'production',
          APP_URL: '',
          PROD_APP_URL: '',
          FRONTEND_URL: '',
          HMS_PORTAL_URL: '',
          CLIENT_PORTAL_BASE_URL: '',
          CLIENT_APP_URL: '',
          CORS_ORIGINS: 'http://localhost:5173',
          [envKey]: 'https://hms.annaamalai.com/',
        });

      const ctx = extractRequestUrlContext({
        headers: {
          origin: 'https://hms.annaamalai.com',
          host: 'api.annaamalai.com',
        },
      });
      expect(`${resolveAppBaseUrl(ctx)}/reset-password?token=live-tok`).toBe(
        'https://hms.annaamalai.com/reset-password?token=live-tok',
      );
      expect(`${resolveAppBaseUrl()}/reset-password?token=live-tok`).toBe(
        'https://hms.annaamalai.com/reset-password?token=live-tok',
      );
      expect(resolvePortalUrl('https://hms.annaamalai.com')).toBe('https://hms.annaamalai.com');
    }
  });

  it('prefers live domain over localhost even when NODE_ENV defaulted to development on a non-local server host', async () => {
    const { extractRequestUrlContext, resolveAppBaseUrl } = await loadPortalModules({
      NODE_ENV: 'development',
      APP_URL: '',
      CLIENT_PORTAL_BASE_URL: '',
      CLIENT_APP_URL: '',
      CORS_ORIGINS: 'http://localhost:5173,https://live.exampleclinic.in',
      TRUST_PROXY_HOPS: '1',
    });

    // Proxy stripped Origin/Referer, only X-Forwarded-Host is present
    const ctx = extractRequestUrlContext({
      headers: {
        'x-forwarded-host': 'api.exampleclinic.in',
        'x-forwarded-proto': 'https',
      },
    });
    expect(`${resolveAppBaseUrl(ctx)}/reset-password?token=t1`).toBe(
      'https://live.exampleclinic.in/reset-password?token=t1',
    );
  });

  it('detects live reverse-proxy same-origin host when TRUST_PROXY_HOPS > 0 and no URL env vars are set', async () => {
    const { extractRequestUrlContext, resolveAppBaseUrl } = await loadPortalModules({
      NODE_ENV: 'production',
      APP_URL: '',
      PROD_APP_URL: '',
      FRONTEND_URL: '',
      HMS_PORTAL_URL: '',
      CLIENT_PORTAL_BASE_URL: '',
      CLIENT_APP_URL: '',
      CORS_ORIGINS: '',
      TRUST_PROXY_HOPS: '1',
    });

    const ctx = extractRequestUrlContext({
      headers: {
        origin: 'https://portal.exampleclinic.in',
        'x-forwarded-host': 'portal.exampleclinic.in',
        'x-forwarded-proto': 'https',
      },
    });
    expect(`${resolveAppBaseUrl(ctx)}/reset-password?token=t2`).toBe(
      'https://portal.exampleclinic.in/reset-password?token=t2',
    );
  });

  it('continues rejecting unallowlisted third-party attacker origins in production', async () => {
    // Production needs TRUST_PROXY_HOPS >= 1, so X-Forwarded-Host is read. Emailed
    // reset links must still ignore it: a client can often set that header.
    const { extractRequestUrlContext, resolveEmailLinkBaseUrl } = await loadPortalModules({
      NODE_ENV: 'production',
      APP_URL: 'https://hms.drnarendran.com',
      CORS_ORIGINS: 'https://hms.drnarendran.com',
      TRUST_PROXY_HOPS: '1',
    });

    const ctx = extractRequestUrlContext({
      headers: {
        origin: 'https://attacker.example',
        'x-forwarded-host': 'attacker.example',
        'x-forwarded-proto': 'https',
      },
    });
    expect(`${resolveEmailLinkBaseUrl(ctx)}/reset-password?token=safe`).toBe(
      'https://hms.drnarendran.com/reset-password?token=safe',
    );
  });

  it('uses the browser origin for emailed links only when it is a configured origin', async () => {
    const { extractRequestUrlContext, resolveEmailLinkBaseUrl } = await loadPortalModules({
      NODE_ENV: 'production',
      APP_URL: 'https://hms.drnarendran.com',
      CORS_ORIGINS: 'https://hms.drnarendran.com,https://master.drnarendran.com',
    });

    const ctx = extractRequestUrlContext({
      headers: { origin: 'https://master.drnarendran.com', host: 'api.drnarendran.com' },
    });
    expect(resolveEmailLinkBaseUrl(ctx)).toBe('https://master.drnarendran.com');
  });
});

