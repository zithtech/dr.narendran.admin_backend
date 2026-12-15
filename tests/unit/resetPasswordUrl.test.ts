import { afterEach, describe, expect, it, vi } from 'vitest';

async function loadPortalModules(envOverrides: Record<string, string>) {
  vi.resetModules();
  for (const [key, value] of Object.entries(envOverrides)) {
    vi.stubEnv(key, value);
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
    const { extractRequestUrlContext, resolveAppBaseUrl } = await loadPortalModules({
      NODE_ENV: 'production',
      APP_URL: 'https://hms.drnarendran.com',
      CORS_ORIGINS: 'https://hms.drnarendran.com',
      TRUST_PROXY_HOPS: '0',
    });

    const ctx = extractRequestUrlContext({
      headers: {
        origin: 'https://attacker.example',
        'x-forwarded-host': 'attacker.example',
        'x-forwarded-proto': 'https',
      },
    });
    expect(`${resolveAppBaseUrl(ctx)}/reset-password?token=safe`).toBe(
      'https://hms.drnarendran.com/reset-password?token=safe',
    );
  });
});

