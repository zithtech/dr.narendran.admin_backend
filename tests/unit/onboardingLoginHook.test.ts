import argon2 from 'argon2';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/modules/users/users.repository.js');
vi.mock('@/modules/onboarding/onboardingEmail.service.js', () => ({
  scheduleOnboardingEmail: vi.fn(),
}));
vi.mock('@/modules/settings/settings.service.js', () => ({
  settingsService: { getSettings: vi.fn().mockResolvedValue(null) },
}));
vi.mock('@/modules/tenant/tenant.auth.service.js', () => ({
  tenantAuthService: { adminLogin: vi.fn() },
}));
vi.mock('@/db/query.js', () => ({
  query: vi.fn().mockResolvedValue([]),
  queryOne: vi.fn().mockResolvedValue(null),
}));

import { UnauthorizedError } from '@/http/errors.js';
import { login } from '@/modules/auth/auth.service.js';
import { scheduleOnboardingEmail } from '@/modules/onboarding/onboardingEmail.service.js';
import { TenantAuthController } from '@/modules/tenant/tenant.auth.controller.js';
import { tenantAuthService } from '@/modules/tenant/tenant.auth.service.js';
import * as usersRepository from '@/modules/users/users.repository.js';

function fakeRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res;
}

function fakeReq(body: Record<string, unknown>) {
  return {
    body,
    get: (name: string) => (name.toLowerCase() === 'origin' ? 'https://hms.example.com' : undefined),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('POST /auth/login hook', () => {
  it('schedules the onboarding email after a successful login and leaves the result shape alone', async () => {
    const passwordHash = await argon2.hash('Correct-Horse-1');
    vi.mocked(usersRepository.findByEmailWithPassword).mockResolvedValue({
      id: 'ua-1',
      email: 'doc@example.com',
      fullName: 'doc@example.com',
      role: 'doctor',
      passwordHash,
      tokenVersion: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);

    const result = await login({ email: 'doc@example.com', password: 'Correct-Horse-1' });

    expect(Object.keys(result)).toEqual(['token', 'role', 'user']);
    expect(scheduleOnboardingEmail).toHaveBeenCalledTimes(1);
    expect(scheduleOnboardingEmail).toHaveBeenCalledWith({
      userId: 'ua-1',
      role: 'doctor',
      loginIdentifier: 'doc@example.com',
    });
  });

  it('does not schedule anything when the credentials are wrong', async () => {
    const passwordHash = await argon2.hash('Correct-Horse-1');
    vi.mocked(usersRepository.findByEmailWithPassword).mockResolvedValue({
      id: 'ua-1',
      email: 'doc@example.com',
      role: 'doctor',
      passwordHash,
      tokenVersion: 0,
    } as never);

    await expect(login({ email: 'doc@example.com', password: 'wrong' })).rejects.toThrow();
    expect(scheduleOnboardingEmail).not.toHaveBeenCalled();
  });
});

describe('POST /tenant/auth/admin-login hook', () => {
  it('responds with the unchanged payload, then schedules the onboarding email', async () => {
    vi.mocked(tenantAuthService.adminLogin).mockResolvedValue({
      id: 'admin-1',
      username: 'newadmin@example.com',
      role: 'ADMIN',
      tenantId: null,
    });
    const res = fakeRes();

    await TenantAuthController.adminLogin(
      fakeReq({ username: 'newadmin@example.com', password: 'Secret-123' }) as never,
      res as never,
    );

    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.body as object)).toEqual([
      'token',
      'role',
      'id',
      'username',
      'firstName',
      'lastName',
      'fullName',
      'logoUrl',
    ]);
    expect(scheduleOnboardingEmail).toHaveBeenCalledWith({
      userId: 'admin-1',
      role: 'ADMIN',
      loginIdentifier: 'newadmin@example.com',
      origin: 'https://hms.example.com',
    });
  });

  it('does not schedule anything when the login fails', async () => {
    vi.mocked(tenantAuthService.adminLogin).mockRejectedValue(
      new UnauthorizedError('Invalid credentials'),
    );

    /* The central error handler turns this into the 401 response. */
    await expect(
      TenantAuthController.adminLogin(
        fakeReq({ username: 'someone', password: 'bad' }) as never,
        fakeRes() as never,
      ),
    ).rejects.toMatchObject({ statusCode: 401, message: 'Invalid credentials' });
    expect(scheduleOnboardingEmail).not.toHaveBeenCalled();
  });
});
