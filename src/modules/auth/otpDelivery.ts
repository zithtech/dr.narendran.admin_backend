import {env} from '@/config/env.js';
import {ServiceUnavailableError, ValidationError} from '@/http/errors.js';
import {logger} from '@/lib/logger.js';

/**
 * Delivers one-time codes by SMS.
 *
 * A code is only useful if it reaches the person who asked for it, so every
 * failure - no provider configured, a number that cannot be dialled, the
 * provider refusing or timing out - is raised to the caller, which then reports
 * failure instead of "sent". The code itself is never logged or returned, with
 * one exception: the opt-in "log" provider for local development, which the
 * env check refuses in production.
 */

export interface OtpMessage {
  /** E.164 number, e.g. +919876543210. */
  to: string;
  code: string;
  expiresInMinutes: number;
}

export interface SmsProvider {
  readonly name: string;
  sendOtp(message: OtpMessage): Promise<void>;
}

/** The provider failed to accept the message. Never carries the code. */
export class SmsDeliveryError extends Error {
  constructor(
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'SmsDeliveryError';
  }
}

/**
 * Normalises a stored phone number to E.164. Numbers without a country code
 * (10 digits, or 11 with a leading trunk 0) get SMS_DEFAULT_COUNTRY_CODE.
 * Returns null for anything that cannot be a dialable number.
 */
export function toE164(
  phone: string,
  defaultCountryCode = env.SMS_DEFAULT_COUNTRY_CODE,
): string | null {
  const trimmed = phone.trim();
  const hasPlus = trimmed.startsWith('+');
  let digits = trimmed.replace(/\D/g, '');
  if (!hasPlus) {
    if (digits.startsWith('00')) digits = digits.slice(2);
    else if (digits.length === 11 && digits.startsWith('0'))
      digits = defaultCountryCode + digits.slice(1);
    else if (digits.length === 10) digits = defaultCountryCode + digits;
  }
  return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
}

function otpText(message: OtpMessage): string {
  return `${message.code} is your Dr. Narendran verification code. It expires in ${message.expiresInMinutes} minutes. Do not share it with anyone.`;
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await res.json();
    return body && typeof body === 'object'
      ? (body as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export const twilioProvider: SmsProvider = {
  name: 'twilio',
  async sendOtp(message) {
    const form = new URLSearchParams({To: message.to, Body: otpText(message)});
    if (env.TWILIO_MESSAGING_SERVICE_SID)
      form.set('MessagingServiceSid', env.TWILIO_MESSAGING_SERVICE_SID);
    else form.set('From', env.TWILIO_FROM_NUMBER);

    const auth = Buffer.from(
      `${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`,
    ).toString('base64');
    const res = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(env.TWILIO_ACCOUNT_SID)}/Messages.json`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form,
        signal: AbortSignal.timeout(env.SMS_TIMEOUT_MS),
      },
    );
    if (!res.ok) {
      const body = await readJson(res);
      throw new SmsDeliveryError('Twilio rejected the message', {
        status: res.status,
        providerCode: body['code'],
      });
    }
  },
};

export const msg91Provider: SmsProvider = {
  name: 'msg91',
  async sendOtp(message) {
    const params = new URLSearchParams({
      template_id: env.MSG91_OTP_TEMPLATE_ID,
      mobile: message.to.replace(/^\+/, ''),
      otp: message.code,
      otp_expiry: String(message.expiresInMinutes),
    });
    const res = await fetch(
      `https://control.msg91.com/api/v5/otp?${params.toString()}`,
      {
        method: 'POST',
        headers: {
          authkey: env.MSG91_AUTH_KEY,
          'Content-Type': 'application/json',
        },
        body: '{}',
        signal: AbortSignal.timeout(env.SMS_TIMEOUT_MS),
      },
    );
    const body = await readJson(res);
    // MSG91 can answer 200 with {"type":"error"}: both must be checked.
    if (!res.ok || body['type'] !== 'success') {
      throw new SmsDeliveryError('MSG91 rejected the message', {
        status: res.status,
        providerType: body['type'],
      });
    }
  },
};

/** Local development only (refused in production by the env check). */
export const logProvider: SmsProvider = {
  name: 'log',
  sendOtp(message) {
    if (env.IS_PRODUCTION) {
      return Promise.reject(
        new SmsDeliveryError('The log SMS provider is disabled in production'),
      );
    }
    logger.warn(
      {to: message.to, code: message.code},
      '[DEV ONLY] OTP not sent by SMS (SMS_PROVIDER=log)',
    );
    return Promise.resolve();
  },
};

function configuredProvider(): SmsProvider | null {
  switch (env.SMS_PROVIDER) {
    case 'twilio':
      return twilioProvider;
    case 'msg91':
      return msg91Provider;
    case 'log':
      return logProvider;
    case '':
    default:
      return null;
  }
}

let providerOverride: SmsProvider | null | undefined;

/** Tests only: replaces the configured provider (undefined restores it). */
export function setSmsProviderForTests(
  provider: SmsProvider | null | undefined,
): void {
  providerOverride = provider;
}

const DELIVERY_FAILED =
  'Could not send the verification code. Please try again.';

/**
 * Sends the code or throws a 503-class error. Callers must treat a throw as
 * "not sent" and must not tell the user otherwise.
 */
export async function deliverOtp(
  phone: string,
  code: string,
  expiresInMinutes: number,
): Promise<void> {
  const provider =
    providerOverride === undefined ? configuredProvider() : providerOverride;
  if (!provider) {
    logger.error(
      'OTP requested but no SMS provider is configured (set SMS_PROVIDER)',
    );
    throw new ServiceUnavailableError(
      'Verification codes cannot be sent right now. Please contact support.',
    );
  }

  const to = toE164(phone);
  if (!to) {
    throw new ValidationError('Enter a valid mobile number.');
  }

  try {
    await provider.sendOtp({to, code, expiresInMinutes});
  } catch (err) {
    const details =
      err instanceof SmsDeliveryError
        ? err.details
        : {error: (err as Error)?.name};
    logger.error(
      {provider: provider.name, ...details},
      'OTP SMS delivery failed',
    );
    throw new ServiceUnavailableError(DELIVERY_FAILED);
  }
}
