import { afterEach, describe, expect, it, vi } from 'vitest';

/** The settings env.ts requires in production; irrelevant to these tests. */
const PRODUCTION_SETTINGS = {
  AWS_ACCESS_KEY_ID: 'key',
  AWS_SECRET_ACCESS_KEY: 'secret',
  SYSTEM_EMAIL: 'mail@clinic.test',
  SYSTEM_APP_PASSWORD: 'password',
  SYSTEM_HOST: 'smtp.clinic.test',
  INTERNAL_SERVICE_SECRET: 'y'.repeat(48),
};

async function loadPortalUrlWith(envOverrides: Record<string, string>) {
  vi.resetModules();
  const saved = { ...process.env };
  Object.assign(process.env, PRODUCTION_SETTINGS, envOverrides);
  try {
    return await import('@/utils/portalUrl.js');
  } finally {
    process.env = saved;
  }
}

afterEach(() => {
  vi.resetModules();
});

describe('Environment-based Portal & App URL resolution', () => {
  it('uses localhost origin when opened locally even if production env URLs exist', async () => {
    const { buildClientPortalLoginUrl, extractRequestOrigin, resolveAppBaseUrl } =
      await loadPortalUrlWith({
        NODE_ENV: 'development',
        CLIENT_PORTAL_BASE_URL: 'https://portal.drnarendran.com',
        CLIENT_APP_URL: 'https://admin.drnarendran.com',
        CORS_ORIGINS: 'https://admin.drnarendran.com,http://localhost:5173',
      });

    const reqOrigin = extractRequestOrigin({
      headers: { origin: 'http://localhost:5173' },
    });
    expect(reqOrigin).toBe('http://localhost:5173');
    expect(resolveAppBaseUrl({ requestOrigin: reqOrigin })).toBe('http://localhost:5173');
    expect(buildClientPortalLoginUrl('tok_local', { requestOrigin: reqOrigin })).toBe(
      'http://localhost:5173/client/login?portal_token=tok_local',
    );
  });

  it('uses the live production origin when it is a configured (allowlisted) origin', async () => {
    const { buildClientPortalLoginUrl, extractRequestOrigin, resolveAppBaseUrl } =
      await loadPortalUrlWith({
        NODE_ENV: 'production',
        CLIENT_PORTAL_BASE_URL: 'http://localhost:5173',
        CLIENT_APP_URL: '',
        CORS_ORIGINS: 'http://localhost:5173,https://live.exampleclinic.in,https://hms.drnarendran.com',
      });

    const refererOrigin = extractRequestOrigin({
      headers: { referer: 'https://live.exampleclinic.in/client-portals' },
    });
    expect(refererOrigin).toBe('https://live.exampleclinic.in');
    expect(resolveAppBaseUrl({ requestOrigin: refererOrigin })).toBe('https://live.exampleclinic.in');
    expect(
      buildClientPortalLoginUrl('tok_live', {
        portalBaseUrl: 'https://hms.drnarendran.com',
      }),
    ).toBe('https://hms.drnarendran.com/client/login?portal_token=tok_live');
  });

  it('uses NODE_ENV-appropriate env fallback when no request headers are present', async () => {
    const prod = await loadPortalUrlWith({
      NODE_ENV: 'production',
      CLIENT_PORTAL_BASE_URL: 'https://portal.drnarendran.com',
      CORS_ORIGINS: 'http://localhost:5173, https://admin.drnarendran.com',
    });
    expect(prod.buildClientPortalLoginUrl('tok_prod')).toBe(
      'https://portal.drnarendran.com/client/login?portal_token=tok_prod',
    );

    const dev = await loadPortalUrlWith({
      NODE_ENV: 'development',
      CLIENT_PORTAL_BASE_URL: '',
      CLIENT_APP_URL: '',
      CORS_ORIGINS: 'https://admin.drnarendran.com, http://localhost:5173',
    });
    expect(dev.buildClientPortalLoginUrl('tok_dev')).toBe(
      'http://localhost:5173/client/login?portal_token=tok_dev',
    );
  });

  it('ignores a caller-supplied portalBaseUrl or request origin that is not allowlisted', async () => {
    const { buildClientPortalLoginUrl, resolveAppBaseUrl } = await loadPortalUrlWith({
      NODE_ENV: 'production',
      CLIENT_PORTAL_BASE_URL: 'https://portal.drnarendran.com',
      CLIENT_APP_URL: '',
      CORS_ORIGINS: 'https://admin.drnarendran.com',
    });

    expect(resolveAppBaseUrl({ portalBaseUrl: 'https://attacker.example' })).toBe(
      'https://portal.drnarendran.com',
    );
    expect(resolveAppBaseUrl({ requestOrigin: 'https://attacker.example' })).toBe(
      'https://portal.drnarendran.com',
    );
    // Local origins are not trusted in production unless configured.
    expect(resolveAppBaseUrl({ requestOrigin: 'http://localhost:9999' })).toBe(
      'https://portal.drnarendran.com',
    );
    expect(
      buildClientPortalLoginUrl('tok', {
        portalBaseUrl: 'https://attacker.example',
        requestOrigin: 'https://admin.drnarendran.com',
      }),
    ).toBe('https://admin.drnarendran.com/client/login?portal_token=tok');
  });

  it('still accepts any local origin outside production', async () => {
    const { resolveAppBaseUrl } = await loadPortalUrlWith({
      NODE_ENV: 'development',
      CLIENT_PORTAL_BASE_URL: '',
      CLIENT_APP_URL: '',
      CORS_ORIGINS: '',
    });
    expect(resolveAppBaseUrl({ requestOrigin: 'http://localhost:5174' })).toBe('http://localhost:5174');
    expect(resolveAppBaseUrl({ portalBaseUrl: 'https://attacker.example' })).not.toBe(
      'https://attacker.example',
    );
  });
});
