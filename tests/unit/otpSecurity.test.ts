import type {Request, Response} from 'express';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const {mockQuery, mockQueryOne, mockGetDoctorByPhone} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockQueryOne: vi.fn(),
  mockGetDoctorByPhone: vi.fn(),
}));

vi.mock('@/db/query.js', () => ({
  query: mockQuery,
  queryOne: mockQueryOne,
}));

vi.mock('@/modules/onboarding/onboardingEmail.service.js', () => ({
  scheduleOnboardingEmail: vi.fn(),
}));

vi.mock('@/modules/doctors/doctors.service.js', () => ({
  doctorsService: {
    getDoctorByPhone: mockGetDoctorByPhone,
  },
}));

import {ServiceUnavailableError, ValidationError} from '@/http/errors.js';
import * as authController from '@/modules/auth/auth.controller.js';
import * as authService from '@/modules/auth/auth.service.js';
import {
  msg91Provider,
  type OtpMessage,
  setSmsProviderForTests,
  type SmsProvider,
  toE164,
  twilioProvider,
} from '@/modules/auth/otpDelivery.js';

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

/** Records every message, like a real SMS gateway would receive it. */
function recordingProvider() {
  const sent: OtpMessage[] = [];
  const provider: SmsProvider = {
    name: 'test',
    sendOtp: vi.fn((message: OtpMessage) => {
      sent.push(message);
      return Promise.resolve();
    }),
  };
  return {provider, sent};
}

/** The INSERT that stored the code: [sql, params]. */
function storedOtpInsert() {
  return mockQueryOne.mock.calls.find(([sql]) =>
    String(sql).includes('INSERT INTO otp_verifications'),
  );
}

let sms: ReturnType<typeof recordingProvider>;

beforeEach(() => {
  vi.clearAllMocks();
  mockQuery.mockResolvedValue([]);
  mockQueryOne.mockResolvedValue({id: 'otp-1'});
  sms = recordingProvider();
  setSmsProviderForTests(sms.provider);
});

afterEach(() => {
  setSmsProviderForTests(undefined);
});

describe('OTP responses never disclose the code', () => {
  it('POST /auth/send-otp returns no code', async () => {
    const res = createMockRes();
    await authController.sendOtp(
      {body: {phone: '+919876543210'}},
      {} as Request,
      res as unknown as Response,
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      success: true,
      message: 'OTP sent successfully',
      phone: '+919876543210',
      expiresInSeconds: 600,
    });
    expect(JSON.stringify(res.body)).not.toContain(sms.sent[0]!.code);
  });

  it('POST /auth/request-otp returns no code', async () => {
    const res = createMockRes();
    await authController.requestOtp(
      {body: {phone: '+919876543210', app: 'patient'}} as any,
      {} as Request,
      res as unknown as Response,
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({message: 'OTP sent successfully'});
  });
});

describe('OTP delivery', () => {
  it.each([
    ['sendOtp', () => authService.sendOtp({phone: '9876543210'})],
    [
      'requestOtp',
      () =>
        authService.requestOtp({phone: '9876543210', app: 'patient'} as any),
    ],
  ])(
    '%s sends the newly generated code to the provider in E.164',
    async (_name, run) => {
      await run();

      expect(sms.sent).toHaveLength(1);
      expect(sms.sent[0]).toMatchObject({
        to: '+919876543210',
        expiresInMinutes: 10,
      });
      expect(sms.sent[0]!.code).toMatch(/^\d{6}$/);
      // What is stored is a hash of that same code, never the code itself.
      const [, params] = storedOtpInsert()!;
      expect(params).toEqual([
        '9876543210',
        expect.stringMatching(/^\$argon2/),
        10,
      ]);
      expect(JSON.stringify(params)).not.toContain(sms.sent[0]!.code);
    },
  );

  it('the delivered code completes verification', async () => {
    await authService.sendOtp({phone: '+919876543210'});
    const [, params] = storedOtpInsert()!;
    const storedHash = (params as unknown[])[1] as string;
    const deliveredCode = sms.sent[0]!.code;

    mockQuery
      .mockResolvedValueOnce([{id: 'otp-1', otp_hash: storedHash}]) // candidates
      .mockResolvedValueOnce([{id: 'otp-1'}]) // mark consumed
      .mockResolvedValue([]);
    mockQueryOne
      .mockResolvedValueOnce({
        id: 'pat-1',
        name: 'Alice',
        phone: '+919876543210',
      })
      .mockResolvedValueOnce(null);

    const result = await authService.verifyOtp({
      phone: '+919876543210',
      code: deliveredCode,
    });
    expect(result.success).toBe(true);
    expect(result.token).toBeTruthy();
  });

  it('reports failure and removes the stored code when the provider fails', async () => {
    setSmsProviderForTests({
      name: 'down',
      sendOtp: () => Promise.reject(new Error('gateway down')),
    });

    await expect(authService.sendOtp({phone: '+919876543210'})).rejects.toThrow(
      ServiceUnavailableError,
    );
    expect(mockQuery).toHaveBeenCalledWith(
      'DELETE FROM otp_verifications WHERE id = $1',
      ['otp-1'],
    );
  });

  it('request-otp propagates a delivery failure instead of answering "sent"', async () => {
    setSmsProviderForTests({
      name: 'down',
      sendOtp: () => Promise.reject(new Error('gateway down')),
    });
    const res = createMockRes();

    await expect(
      authController.requestOtp(
        {body: {phone: '+919876543210', app: 'patient'}} as any,
        {} as Request,
        res as unknown as Response,
      ),
    ).rejects.toThrow(ServiceUnavailableError);
    expect(res.body).toBeUndefined();
  });

  it('reports failure and sends nothing when the code cannot be stored', async () => {
    mockQueryOne.mockRejectedValueOnce(new Error('db down'));

    await expect(authService.sendOtp({phone: '+919876543210'})).rejects.toThrow(
      ServiceUnavailableError,
    );
    expect(sms.sent).toHaveLength(0);
  });

  it('reports failure when no SMS provider is configured', async () => {
    setSmsProviderForTests(null);

    await expect(authService.sendOtp({phone: '+919876543210'})).rejects.toThrow(
      ServiceUnavailableError,
    );
    expect(mockQuery).toHaveBeenCalledWith(
      'DELETE FROM otp_verifications WHERE id = $1',
      ['otp-1'],
    );
  });

  it('rejects an undialable number before storing anything', async () => {
    await expect(authService.sendOtp({phone: '12345'})).rejects.toThrow(
      ValidationError,
    );
    expect(storedOtpInsert()).toBeUndefined();
    expect(sms.sent).toHaveLength(0);
  });

  it('still rejects a code that was never issued', async () => {
    mockQuery.mockResolvedValueOnce([]);
    await expect(
      authService.verifyOtp({phone: '+919876543210', code: '123456'}),
    ).rejects.toThrow(/Incorrect verification code/i);
  });
});

describe('phone normalisation', () => {
  it.each([
    ['9876543210', '+919876543210'],
    ['09876543210', '+919876543210'],
    ['+91 98765 43210', '+919876543210'],
    ['919876543210', '+919876543210'],
    ['+14155550123', '+14155550123'],
    ['0014155550123', '+14155550123'],
    ['12345', null],
    ['', null],
  ])('%s -> %s', (input, expected) => {
    expect(toE164(input, '91')).toBe(expected);
  });
});

describe('SMS providers', () => {
  const message: OtpMessage = {
    to: '+919876543210',
    code: '482913',
    expiresInMinutes: 10,
  };
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('Twilio: posts the code to the Messages API', async () => {
    fetchMock.mockResolvedValue(new Response('{}', {status: 201}));
    await twilioProvider.sendOtp(message);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(
      /^https:\/\/api\.twilio\.com\/2010-04-01\/Accounts\/.*\/Messages\.json$/,
    );
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toMatch(/^Basic /);
    const form = init.body as URLSearchParams;
    expect(form.get('To')).toBe('+919876543210');
    expect(form.get('Body')).toContain('482913');
  });

  it('Twilio: a rejected message is an error', async () => {
    fetchMock.mockResolvedValue(new Response('{"code":21211}', {status: 400}));
    await expect(twilioProvider.sendOtp(message)).rejects.toThrow(
      'Twilio rejected the message',
    );
  });

  it('MSG91: posts the code to the OTP API without the plus sign', async () => {
    fetchMock.mockResolvedValue(
      new Response('{"type":"success"}', {status: 200}),
    );
    await msg91Provider.sendOtp(message);

    const [url, init] = fetchMock.mock.calls[0]!;
    const parsed = new URL(String(url));
    expect(parsed.origin + parsed.pathname).toBe(
      'https://control.msg91.com/api/v5/otp',
    );
    expect(parsed.searchParams.get('mobile')).toBe('919876543210');
    expect(parsed.searchParams.get('otp')).toBe('482913');
    expect(init.headers).toHaveProperty('authkey');
  });

  it('MSG91: a 200 with type "error" is still an error', async () => {
    fetchMock.mockResolvedValue(
      new Response('{"type":"error","message":"bad template"}', {status: 200}),
    );
    await expect(msg91Provider.sendOtp(message)).rejects.toThrow(
      'MSG91 rejected the message',
    );
  });
});
