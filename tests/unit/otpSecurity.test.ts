import argon2 from 'argon2';
import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockQuery, mockQueryOne, mockCreateOtp } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockQueryOne: vi.fn(),
  mockCreateOtp: vi.fn(),
}));

vi.mock('@/db/query.js', () => ({
  query: mockQuery,
  queryOne: mockQueryOne,
}));

vi.mock('@/modules/auth/otp.repository.js', () => ({
  createOtp: mockCreateOtp,
}));

vi.mock('@/modules/onboarding/onboardingEmail.service.js', () => ({
  scheduleOnboardingEmail: vi.fn(),
}));

vi.mock('@/modules/doctors/doctors.service.js', () => ({
  doctorsService: {
    getDoctorByPhone: vi.fn(),
  },
}));

import * as authController from '@/modules/auth/auth.controller.js';
import * as authService from '@/modules/auth/auth.service.js';

function createMockRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

describe('OTP response & bypass security controls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue([]);
    mockQueryOne.mockResolvedValue(null);
    mockCreateOtp.mockResolvedValue({ id: 'otp-1' });
  });

  it('POST /auth/send-otp never returns otp, devOtp, or otpCode in response', async () => {
    const res = createMockRes();
    await authController.sendOtp(
      { body: { phone: '+919876543210' } } as any,
      {} as Request,
      res as unknown as Response,
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      success: true,
      message: 'OTP sent successfully',
      phone: '+919876543210',
      expiresInSeconds: 300,
    });
    expect(res.body).not.toHaveProperty('otp');
    expect(res.body).not.toHaveProperty('devOtp');
    expect(res.body).not.toHaveProperty('otpCode');
  });

  it('POST /auth/request-otp never returns otp or devOtp in response', async () => {
    const res = createMockRes();
    await authController.requestOtp(
      { body: { phone: '+919876543210', app: 'patient' } } as any,
      {} as Request,
      res as unknown as Response,
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ message: 'OTP sent successfully' });
    expect(res.body).not.toHaveProperty('otp');
    expect(res.body).not.toHaveProperty('devOtp');
  });

  it('rejects 123456 bypass when no matching hashed OTP exists in DB', async () => {
    mockQuery.mockResolvedValueOnce([]); // no rows in otp_verifications

    await expect(
      authService.verifyOtp({ phone: '+919876543210', code: '123456' }),
    ).rejects.toThrow(/Incorrect verification code/i);
  });

  it('accepts a valid argon2-hashed OTP from otp_verifications and marks it consumed', async () => {
    const hash = await argon2.hash('654321', { timeCost: 2, memoryCost: 15360 });
    mockQuery
      .mockResolvedValueOnce([{ id: 'otp-row-1', otp_hash: hash }]) // candidates
      .mockResolvedValueOnce([{ id: 'otp-row-1' }]) // UPDATE consumed_at ... RETURNING id
      .mockResolvedValue([]); // createUserSession

    mockQueryOne
      .mockResolvedValueOnce({ id: 'pat-1', name: 'Alice', phone: '+919876543210' }) // patient
      .mockResolvedValueOnce(null); // user_accounts

    const result = await authService.verifyOtp({
      phone: '+919876543210',
      code: '654321',
    });

    expect(result.success).toBe(true);
    expect(result.token).toBeTruthy();
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE otp_verifications SET consumed_at = NOW()'),
      ['otp-row-1'],
    );
  });
});

