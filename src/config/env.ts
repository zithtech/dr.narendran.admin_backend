import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

/**
 * Environment configuration.
 *
 * This module validates `process.env` at IMPORT time and throws if anything is
 * missing or malformed. That is deliberate: the alternative is an app that
 * boots "successfully" and then fails at 3am on the first request that touches
 * an `undefined` config value. Fail loudly at startup instead.
 *
 * This is the ONLY module in the codebase permitted to read `process.env`.
 * Everything else imports `env` from here and gets fully-typed values.
 */

loadDotenv();

/** `.env` files only hold strings, so booleans arrive as "true" / "false". */
const booleanFromEnv = z
  .enum(['true', 'false'])
  .transform(value => value === 'true');

const baseSchema = z.object({
  /* No default: 'development' switches off rate limiting and accepts a fixed
     OTP code, so a server that forgot to set this must not start. */
  NODE_ENV: z.enum(['development', 'test', 'production'], {
    error: 'must be set to development, test or production',
  }),

  PORT: z.coerce.number().int().positive().max(65_535).default(5000),

  ENABLE_SCHEDULERS: booleanFromEnv.default(false),

  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required')
    .startsWith('postgres', 'must be a postgresql:// connection string'),

  /* Only required when NODE_ENV=test; see the refinement below. */
  TEST_DATABASE_URL: z.string().min(1).optional(),
  /* Connection string for the API at runtime. Must be a NON-superuser role
     without BYPASSRLS, otherwise Postgres skips every row-level-security policy.
     DATABASE_URL stays the owner/superuser login used by migrations
     (node-pg-migrate reads DATABASE_URL). Falls back to DATABASE_URL if unset. */
  APP_DATABASE_URL: z.string().min(1).optional(),
  /* Login used only to create, migrate and drop tenant databases (needs
     CREATEDB and ownership of what it creates). The runtime role above
     deliberately lacks CREATEDB, so provisioning must not use it. Falls back
     to DATABASE_URL, the owner login. */
  PROVISIONING_DATABASE_URL: z.string().min(1).optional(),
  /* When true, refuse to start if the runtime role bypasses RLS. */
  DB_REQUIRE_RLS: booleanFromEnv.default(false),

  /* `.default()` sits after `.transform()`, so it supplies the OUTPUT value
     (a boolean) for a missing variable, not the raw "true"/"false" string. */
  DB_SSL: booleanFromEnv.default(false),
  DB_SSL_REJECT_UNAUTHORIZED: booleanFromEnv.default(true),
  DB_POOL_MAX: z.coerce.number().int().positive().max(100).default(10),

  /* 32 chars is the floor for an HMAC-SHA256 signing key. A short secret is
     the quiet way JWT auth becomes forgeable, so it is enforced, not advised. */
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().min(1).default('7d'),
  /* Lifetime for browser sessions (admin web, master, lab and client portals).
     Browser tokens live in localStorage, where any XSS can read them, so they
     are kept short. JWT_EXPIRES_IN still applies to the mobile apps. */
  WEB_SESSION_EXPIRES_IN: z.string().min(1).default('12h'),

  /* 'silent' is a real pino level and the only sane setting for a test run,
     where log output is noise that buries the assertion failures. */
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),

  /* Comma-separated allowlist. Empty string means "no browser origin is
     allowed", which is the correct default for an API whose only clients are
     native apps. */
  CORS_ORIGINS: z.string().default(''),
  FRONTEND_URL: z
    .string()
    .trim()
    .url()
    .optional()
    .or(z.literal(''))
    .transform(v => v || undefined),
  LOCAL_APP_URL: z
    .string()
    .trim()
    .url()
    .optional()
    .or(z.literal(''))
    .transform(v => v || undefined),
  PROD_APP_URL: z
    .string()
    .trim()
    .url()
    .optional()
    .or(z.literal(''))
    .transform(v => v || undefined),
  CLIENT_PORTAL_BASE_URL: z
    .string()
    .trim()
    .url()
    .optional()
    .or(z.literal(''))
    .transform(v => v || undefined),
  CLIENT_APP_URL: z
    .string()
    .trim()
    .url()
    .optional()
    .or(z.literal(''))
    .transform(v => v || undefined),

  /* Our servers sit behind one proxy (Traefik). With 0, every user would share
     the proxy's IP address and one rate limit. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(1),

  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
  SKIP_RATE_LIMIT: booleanFromEnv.default(false),

  /* AWS S3 / Cloudflare R2 Configuration */
  AWS_REGION: z.string().default('ap-south-2'),
  AWS_ACCESS_KEY_ID: z.string().default(''),
  AWS_SECRET_ACCESS_KEY: z.string().default(''),
  S3_BUCKET_NAME: z.string().default(''),

  /* Cloudflare R2 Configuration (S3-compatible) */
  R2_ACCOUNT_ID: z.string().default(''),
  R2_ACCESS_KEY_ID: z.string().default(''),
  R2_SECRET_ACCESS_KEY: z.string().default(''),
  R2_BUCKET_NAME: z.string().default(''),
  R2_ENDPOINT: z.string().default(''),
  R2_PUBLIC_URL: z.string().default(''),

  SYSTEM_EMAIL: z.string().email().default('system@example.com'),
  SYSTEM_APP_PASSWORD: z.string().default(''),
  SYSTEM_HOST: z.string().default('smtp.example.com'),
  SYSTEM_PORT: z.coerce.number().int().positive().default(465),
  SYSTEM_SECURE: booleanFromEnv.default(true),

  /* Onboarding (first-login welcome) email. HMS_PORTAL_URL is the sign-in
     address the email links to; when empty, the requesting web origin is used
     if it is an allowed CORS origin. SUPPORT_EMAIL is shown as the help
     contact; when empty, the email points users to their administrator. */
  APP_URL: z
    .string()
    .url('APP_URL must be a valid URL')
    .refine(
      (val) => {
        try {
          const proto = new URL(val).protocol;
          return proto === 'http:' || proto === 'https:';
        } catch {
          return false;
        }
      },
      { message: 'APP_URL must use http:// or https://' },
    )
    .default('http://localhost:5173'),
  HMS_PORTAL_URL: z.string().default(''),
  SUPPORT_EMAIL: z.string().default(''),
  /* Key that encrypts an account's initial password between account creation
     and its onboarding email (AES-256-GCM): 32 bytes as 64 hex chars or
     base64. When empty, a key is derived from JWT_SECRET. */
  ONBOARDING_CREDENTIAL_KEY: z.string().default(''),
  GEMINI_API_KEY: z.string().default(""),

  /* Internal Service-to-Service Communication (Patient/Doctor Backend) */
  PATIENT_BACKEND_URL: z.string().url().default('http://localhost:4000/api'),
  /* Gives admin access to the order endpoints. Must equal
     INTERNAL_SERVICE_KEY in the patient/doctor backend. The default only works
     outside production. */
  INTERNAL_SERVICE_SECRET: z.string().default('dr-narendran-internal-key-secret'),
  PATIENT_BACKEND_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),

  /* SMS delivery of one-time codes (src/modules/auth/otpDelivery.ts).
     SMS_PROVIDER: "twilio" or "msg91" send real messages; "log" writes the code
     to the server log and is refused in production; empty means no provider, so
     every OTP request fails instead of reporting a code that was never sent.
     SMS_DEFAULT_COUNTRY_CODE prefixes numbers stored without one. */
  SMS_PROVIDER: z.enum(['', 'twilio', 'msg91', 'log']).default(''),
  SMS_DEFAULT_COUNTRY_CODE: z
    .string()
    .regex(/^\d{1,4}$/, 'SMS_DEFAULT_COUNTRY_CODE must be digits, e.g. 91')
    .default('91'),
  SMS_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
  /* Twilio: a sender number or a Messaging Service SID is required. */
  TWILIO_ACCOUNT_SID: z.string().default(''),
  TWILIO_AUTH_TOKEN: z.string().default(''),
  TWILIO_FROM_NUMBER: z.string().default(''),
  TWILIO_MESSAGING_SERVICE_SID: z.string().default(''),
  /* MSG91 OTP API: an approved DLT template carrying the ##OTP## variable. */
  MSG91_AUTH_KEY: z.string().default(''),
  MSG91_OTP_TEMPLATE_ID: z.string().default(''),

  /* Firebase Admin Configuration */
  FIREBASE_PROJECT_ID: z.string().default(''),
  FIREBASE_CLIENT_EMAIL: z.string().default(''),
  FIREBASE_PRIVATE_KEY: z.string().default(''),
  GOOGLE_APPLICATION_CREDENTIALS: z.string().default(''),
});

/** Values published in this repository, so never safe on a real server. */
const PLACEHOLDER = /change_me|replace-me|example\.com|dr-narendran-internal-key-secret|drnarendran_internal_service_secret_key_32chars/i;

/** Must be set to a real value when NODE_ENV=production. */
const REQUIRED_IN_PRODUCTION = [
  'JWT_SECRET',
  'SYSTEM_EMAIL',
  'SYSTEM_APP_PASSWORD',
  'SYSTEM_HOST',
  'INTERNAL_SERVICE_SECRET',
] as const;

/** Reports every setting that is fine on a laptop but not on a real server. */
function checkProduction(
  values: z.infer<typeof baseSchema>,
  ctx: z.core.$RefinementCtx<z.infer<typeof baseSchema>>,
): void {
  if (values.NODE_ENV !== 'production') return;
  const report = (key: string, message: string) => {
    ctx.addIssue({ code: 'custom', path: [key], message });
  };

  for (const key of REQUIRED_IN_PRODUCTION) {
    const value = values[key].trim();
    if (value === '') report(key, 'is required in production');
    else if (PLACEHOLDER.test(value)) report(key, 'still has the example value');
  }

  /* Files go to R2 when it is configured, else to S3 (see s3.service.ts). */
  const usesR2 = Boolean(values.R2_ACCOUNT_ID || values.R2_ACCESS_KEY_ID || values.R2_ENDPOINT);
  const storage = {
    S3_BUCKET_NAME: (usesR2 && values.R2_BUCKET_NAME) || values.S3_BUCKET_NAME,
    AWS_ACCESS_KEY_ID: (usesR2 && values.R2_ACCESS_KEY_ID) || values.AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: (usesR2 && values.R2_SECRET_ACCESS_KEY) || values.AWS_SECRET_ACCESS_KEY,
  };
  for (const [key, value] of Object.entries(storage)) {
    if (value.trim() === '') report(key, 'is required in production (or its R2 equivalent)');
  }

  if (values.TRUST_PROXY_HOPS < 1) {
    report('TRUST_PROXY_HOPS', 'must be at least 1 in production (the number of proxies in front of the app)');
  }
}

const envSchema = baseSchema.superRefine(checkProduction);

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const details = parsed.error.issues
    .map(issue => {
      const key = issue.path.join('.') || '(root)';
      return `  - ${key}: ${issue.message}`;
    })
    .join('\n');

  throw new Error(
    `Invalid environment configuration:\n${details}\n\n` +
    'Copy .env.example to .env and fill in the missing values.',
  );
}

const raw = parsed.data;

/* SMS provider settings are checked at startup, not at the first login attempt. */
function smsConfigProblems(): string[] {
  const problems: string[] = [];
  if (raw.SMS_PROVIDER === 'log' && raw.NODE_ENV === 'production') {
    problems.push('SMS_PROVIDER=log writes codes to the log and is not allowed in production.');
  }
  if (raw.SMS_PROVIDER === 'twilio') {
    if (!raw.TWILIO_ACCOUNT_SID || !raw.TWILIO_AUTH_TOKEN) {
      problems.push('SMS_PROVIDER=twilio needs TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN.');
    }
    if (!raw.TWILIO_FROM_NUMBER && !raw.TWILIO_MESSAGING_SERVICE_SID) {
      problems.push('SMS_PROVIDER=twilio needs TWILIO_FROM_NUMBER or TWILIO_MESSAGING_SERVICE_SID.');
    }
  }
  if (raw.SMS_PROVIDER === 'msg91' && (!raw.MSG91_AUTH_KEY || !raw.MSG91_OTP_TEMPLATE_ID)) {
    problems.push('SMS_PROVIDER=msg91 needs MSG91_AUTH_KEY and MSG91_OTP_TEMPLATE_ID.');
  }
  return problems;
}

const smsProblems = smsConfigProblems();
if (smsProblems.length > 0) {
  throw new Error(`Invalid environment configuration:\n  - ${smsProblems.join('\n  - ')}`);
}

/**
 * The connection string actually used by the pool.
 *
 * Under NODE_ENV=test this resolves to TEST_DATABASE_URL, because the suite
 * TRUNCATEs tables between tests. Pointing it at the dev database would wipe
 * real data, so the two guards below are load-bearing, not defensive noise.
 */
function resolveDatabaseUrl(): string {
  if (raw.NODE_ENV !== 'test') {
    return raw.APP_DATABASE_URL || raw.DATABASE_URL;
  }

  if (!raw.TEST_DATABASE_URL) {
    throw new Error(
      'TEST_DATABASE_URL must be set when NODE_ENV=test. The test suite ' +
      'truncates tables, so it must never point at the dev database.',
    );
  }

  if (raw.TEST_DATABASE_URL === raw.DATABASE_URL) {
    throw new Error(
      'TEST_DATABASE_URL is identical to DATABASE_URL. Refusing to run ' +
      'destructive tests against the development database.',
    );
  }

  return raw.TEST_DATABASE_URL;
}

export const env = Object.freeze({
  ...raw,
  APP_URL: raw.APP_URL.replace(/\/+$/, ''),
  DATABASE_URL_ACTIVE: resolveDatabaseUrl(),
  /* Owner login for tenant database provisioning (see PROVISIONING_DATABASE_URL). */
  PROVISIONING_DATABASE_URL_ACTIVE:
    raw.NODE_ENV === 'test'
      ? resolveDatabaseUrl()
      : raw.PROVISIONING_DATABASE_URL || raw.DATABASE_URL,
  IS_PRODUCTION: raw.NODE_ENV === 'production',
  IS_TEST: raw.NODE_ENV === 'test',
  IS_DEVELOPMENT: raw.NODE_ENV === 'development',
  /* Parsed once here rather than re-split on every CORS preflight. */
  CORS_ORIGIN_LIST: raw.CORS_ORIGINS.split(',')
    .map(origin => origin.trim())
    .filter(origin => origin.length > 0),
});

export type Env = typeof env;
