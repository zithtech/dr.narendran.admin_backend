import {beforeEach, describe, expect, it, vi} from 'vitest';

const {mockQuery, mockGetReadUrl} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockGetReadUrl: vi.fn((key: string) =>
    Promise.resolve(`https://signed.example/${key}?X-Amz-Signature=abc`),
  ),
}));

vi.mock('@/db/pool.js', () => ({
  pool: {
    connect: vi.fn(() => Promise.resolve({query: mockQuery, release: vi.fn()})),
    query: mockQuery,
  },
}));
vi.mock('@/modules/s3/s3.service.js', () => ({
  s3Service: {getReadUrl: mockGetReadUrl, getBucketName: () => 'dr-bucket'},
}));

import {
  publicLogoDisplayUrl,
  settingsService,
} from '@/modules/settings/settings.service.js';

const S3 = 'https://s3.ap-south-2.amazonaws.com/dr-bucket';

describe('Logo for the signed-out login pages', () => {
  beforeEach(() => vi.clearAllMocks());

  it('signs an uploaded logo from the branding folder', async () => {
    const shown = await publicLogoDisplayUrl(`${S3}/branding/logos/logo-1.png`);
    expect(shown).toBe(
      'https://signed.example/branding/logos/logo-1.png?X-Amz-Signature=abc',
    );
  });

  it('never signs another stored file put in logo_url by hand', async () => {
    await expect(
      publicLogoDisplayUrl(`${S3}/lab_reports/patient-1/report.pdf`),
    ).resolves.toBe('');
    await expect(
      publicLogoDisplayUrl('medical-documents/p1/scan.png'),
    ).resolves.toBe('');
    expect(mockGetReadUrl).not.toHaveBeenCalled();
  });

  it('shows an outside https image as it is, and the default logo otherwise', async () => {
    await expect(
      publicLogoDisplayUrl('https://cdn.example.com/logo.png'),
    ).resolves.toBe('https://cdn.example.com/logo.png');
    await expect(publicLogoDisplayUrl('')).resolves.toBe('');
    await expect(
      publicLogoDisplayUrl('http://plain.example.com/logo.png'),
    ).resolves.toBe('');
    await expect(publicLogoDisplayUrl('javascript:alert(1)')).resolves.toBe('');
  });

  it('falls back to the default logo when signing fails', async () => {
    mockGetReadUrl.mockRejectedValueOnce(new Error('no credentials'));
    await expect(
      publicLogoDisplayUrl(`${S3}/branding/logos/logo-1.png`),
    ).resolves.toBe('');
  });

  it('public branding keeps the saved logoUrl and adds the display link', async () => {
    mockQuery.mockResolvedValue({
      rows: [
        {key: 'first_name', value: 'Annaamalai'},
        {key: 'logo_url', value: `${S3}/branding/logos/logo-1.png`},
      ],
    });
    const branding = await settingsService.getPublicBranding();
    expect(branding.logoUrl).toBe(`${S3}/branding/logos/logo-1.png`);
    expect(branding.logoDisplayUrl).toMatch(
      /^https:\/\/signed\.example\/branding\/logos\/logo-1\.png\?/,
    );
    expect(branding.firstName).toBe('Annaamalai');
  });
});

describe('One logo everywhere: the one active in Settings', () => {
  const ACTIVE = `${S3}/branding/logos/logo-2-active.png`;
  const STALE = `${S3}/branding/logos/logo-1-old.png`;

  /** app_settings holds `active`; every user table holds a stale logo of its own. */
  function database(active: string | null) {
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM app_settings')) {
        const rows = [{key: 'first_name', value: 'Annaamalai'}];
        if (active) rows.push({key: 'logo_url', value: active});
        return Promise.resolve({rows});
      }
      if (/FROM (admin_users|user_accounts|master_admin_users)/.test(sql)) {
        return Promise.resolve({
          rows: [
            {id: 'u1', username: 'a@b.c', role: 'SUPER_ADMIN', logo_url: STALE},
          ],
        });
      }
      return Promise.resolve({rows: []});
    });
  }

  beforeEach(() => vi.clearAllMocks());

  it('the side navigation (GET /settings) gets the active logo, not the user row logo', async () => {
    database(ACTIVE);
    const settings = await settingsService.getSettings('u1');
    expect(settings.logoUrl).toBe(ACTIVE);
    // ... and it is the same one the login pages are given.
    const branding = await settingsService.getPublicBranding();
    expect(branding.logoUrl).toBe(settings.logoUrl);
  });

  it('with no active logo, both get none (the default logo), whatever a user row holds', async () => {
    database(null);
    const settings = await settingsService.getSettings('u1');
    const branding = await settingsService.getPublicBranding();
    expect(settings.logoUrl).toBe('');
    expect(branding.logoUrl).toBe('');
    expect(branding.logoDisplayUrl).toBe('');
  });
});
