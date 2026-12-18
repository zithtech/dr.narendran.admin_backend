import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockPoolQuery,
  mockRelease,
  mockConnect,
  mockSendMail,
  mockGetSettings,
} = vi.hoisted(() => {
  const mockPoolQuery = vi.fn();
  const mockRelease = vi.fn();
  const mockConnect = vi.fn(async () => ({
    query: mockPoolQuery,
    release: mockRelease,
  }));
  const mockSendMail = vi.fn().mockResolvedValue({ messageId: 'msg-1' });
  const mockGetSettings = vi.fn().mockResolvedValue(null);
  return { mockPoolQuery, mockRelease, mockConnect, mockSendMail, mockGetSettings };
});

vi.mock('@/config/env.js', async () => {
  const actual = await vi.importActual<typeof import('@/config/env.js')>('@/config/env.js');
  return {
    env: {
      ...actual.env,
      APP_URL: 'https://hms.drnarendran.example',
      // Pinned so the developer's own .env cannot change which origin is chosen.
      PROD_APP_URL: undefined,
      CLIENT_PORTAL_BASE_URL: undefined,
      CLIENT_APP_URL: undefined,
      FRONTEND_URL: undefined,
      HMS_PORTAL_URL: '',
      LOCAL_APP_URL: undefined,
      CORS_ORIGIN_LIST: ['https://portal.drnarendran.example'],
      // Behind a trusted proxy, as in production: X-Forwarded-Host is read.
      TRUST_PROXY_HOPS: 1,
    },
  };
});

vi.mock('@/db/pool.js', () => ({
  pool: {
    connect: mockConnect,
    query: mockPoolQuery,
  },
}));

vi.mock('@/db/tenant-pool.js', () => ({
  getTenantPool: vi.fn(),
}));

vi.mock('@/modules/settings/settings.service.js', () => ({
  settingsService: {
    getSettings: mockGetSettings,
  },
}));

vi.mock('nodemailer', () => {
  const createTransport = vi.fn(() => ({
    sendMail: mockSendMail,
  }));
  return {
    createTransport,
    default: {
      createTransport,
    },
  };
});

import { TenantAuthController } from '@/modules/tenant/tenant.auth.controller.js';
import { tenantAuthService } from '@/modules/tenant/tenant.auth.service.js';

describe('Password reset link origin hardening', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPoolQuery
      .mockResolvedValueOnce({ rows: [] }) // initResetTokensTable
      .mockResolvedValueOnce({
        rows: [
          {
            id: '11111111-1111-4111-8111-111111111111',
            username: 'doctor@example.com',
            first_name: 'Jane',
            last_name: 'Doe',
          },
        ],
      }) // admin_users lookup
      .mockResolvedValueOnce({ rows: [] }) // invalidate old reset tokens
      .mockResolvedValueOnce({ rows: [] }); // insert new token
  });

  it('ignores forged Origin and Referer headers and builds reset URL from env.APP_URL', async () => {
    const req = {
      body: { email: 'doctor@example.com' },
      headers: {
        origin: 'https://evil.attacker.com',
        referer: 'https://evil.attacker.com/phish',
        'x-forwarded-host': 'evil.attacker.com',
        'x-forwarded-proto': 'https',
      },
    } as unknown as Request;

    const jsonMock = vi.fn();
    const res = {
      status: vi.fn().mockReturnThis(),
      json: jsonMock,
    } as unknown as Response;

    await TenantAuthController.forgotPassword(req, res);

    expect(mockSendMail).toHaveBeenCalledTimes(1);
    const mailOptions = mockSendMail.mock.calls[0]?.[0] as { html: string; text: string };
    expect(mailOptions.html).toContain('https://hms.drnarendran.example/reset-password?token=');
    expect(mailOptions.text).toContain('https://hms.drnarendran.example/reset-password?token=');
    expect(mailOptions.html).not.toContain('evil.attacker.com');
    expect(mailOptions.text).not.toContain('evil.attacker.com');
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it('sends the link to the configured web origin the request came from', async () => {
    const req = {
      body: { email: 'doctor@example.com' },
      headers: { origin: 'https://portal.drnarendran.example', host: 'api.drnarendran.example' },
    } as unknown as Request;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as unknown as Response;

    await TenantAuthController.forgotPassword(req, res);

    expect(mockSendMail).toHaveBeenCalledTimes(1);
    const mailOptions = mockSendMail.mock.calls[0]?.[0] as { html: string; text: string };
    expect(mailOptions.html).toContain('https://portal.drnarendran.example/reset-password?token=');
    expect(mailOptions.text).toContain('https://portal.drnarendran.example/reset-password?token=');
  });

  it('requestPasswordReset builds links strictly from configured env.APP_URL', async () => {
    await tenantAuthService.requestPasswordReset('doctor@example.com');

    expect(mockSendMail).toHaveBeenCalledTimes(1);
    const mailOptions = mockSendMail.mock.calls[0]?.[0] as { html: string; text: string };
    expect(mailOptions.html).toContain('https://hms.drnarendran.example/reset-password?token=');
    expect(mailOptions.html).toContain('https://hms.drnarendran.example/assets/brand-logo.png');
  });
});
