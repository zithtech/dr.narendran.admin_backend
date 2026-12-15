/* eslint-disable */
import crypto from 'node:crypto';

import argon2 from 'argon2';

import { query, queryOne } from '@/db/query.js';
import {
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  UnauthorizedError,
  ValidationError,
} from '@/http/errors.js';
import { logger } from '@/lib/logger.js';
import { toMobile, toStoredPhone } from '@/lib/phone.js';
import { doctorsService } from '@/modules/doctors/doctors.service.js';
import { scheduleOnboardingEmail } from '@/modules/onboarding/onboardingEmail.service.js';
import * as usersRepository from '@/modules/users/users.repository.js';
import { verifyPassword } from '@/modules/users/users.service.js';
import type { UserRole } from '@/modules/users/users.types.js';

import type {
  LoginInput,
  RegisterPatientInput,
  RequestOtpInput,
  SendOtpInput,
  VerifyOtpInput,
} from './auth.schema.js';
import { deliverOtp, toE164 } from './otpDelivery.js';
import * as otpRepository from './otp.repository.js';
import {
  findOrCreatePatientAccount,
  linkPatientAccount,
} from './patientAccount.js';
import { signAccessToken } from './tokens.js';
import { resolveHomeTenantId } from '@/modules/tenant/currentTenant.js';

const DUMMY_HASH =
  '$argon2id$v=19$m=19456,p=1,t=2$hD4wNp1vhAR0UgIku42HhQ$T4kcMF+8f8XsjChdbrICBIn6cVMAVkd0c2wRp9Y50w8';

export interface LoginResult {
  token: string;
  role?: string | undefined;
  user?: {
    id: string;
    email: string;
    role: string;
  } | undefined;
}

export interface SendOtpResult {
  success: boolean;
  message: string;
  phone: string;
  expiresInSeconds: number;
}

export interface VerifyOtpResult {
  success: boolean;
  user_exists?: boolean;
  is_profile_complete?: boolean;
  is_new_user?: boolean;
  phone?: string;
  message?: string;
  isNewUser: boolean;
  patient?: any;
  token?: string | undefined;
  verificationToken?: string | undefined;
  user?:
  | {
    id: string;
    phone: string;
    fullName?: string | undefined;
    email?: string | undefined;
    dob?: string | undefined;
    gender?: string | undefined;
    role: string;
  }
  | undefined;
  prefilledProfile?: Record<string, unknown> | undefined;
}

export interface RegisterPatientResult {
  token: string;
  user: {
    id: string;
    phone: string;
    fullName?: string | undefined;
    email?: string | undefined;
    dob?: string | undefined;
    gender?: string | undefined;
    role: 'patient';
  };
}

export async function login(input: LoginInput): Promise<LoginResult> {
  const user = await usersRepository.findByEmailWithPassword(input.email);

  let passwordMatches = false;
  if (user) {
    try {
      passwordMatches = await argon2.verify(user.passwordHash, input.password);
    } catch {
      passwordMatches = user.passwordHash === input.password;
    }
    if (!passwordMatches && user.passwordHash === input.password) {
      passwordMatches = true;
    }
  }

  if (user === null || !passwordMatches) {
    throw new UnauthorizedError('Invalid email or password');
  }

  await createUserSession(user.id);
  // First-login welcome email: async, once per account, never affects login.
  scheduleOnboardingEmail({ userId: user.id, role: user.role, loginIdentifier: input.email });
  return {
    token: signAccessToken({
      sub: user.id,
      email: user.email,
      role: user.role,
      tokenVersion: user.tokenVersion,
      tenantId: await resolveHomeTenantId(),
    }),
    role: user.role,
    user: {
      id: user.id,
      email: user.email,
      role: user.role,
    },
  };
}

/** Wrong guesses allowed per code before it is retired. */
const OTP_MAX_ATTEMPTS = 5;

/** Cryptographically random numeric code. Never log the result. */
export function genNumericOTP(length = 6): string {
  const max = 10 ** length;
  const min = 10 ** (length - 1);
  return crypto.randomInt(min, max).toString();
}

/** How long an issued code stays valid. */
const OTP_TTL_MINUTES = 10;

/**
 * Removes a stored code whose SMS could not be sent, so no unusable code
 * lingers. Best effort: a leftover row is harmless (nobody knows its code)
 * and expires on its own.
 */
async function retireUndeliveredOtp(otpId: string | undefined): Promise<void> {
  if (!otpId) return;
  try {
    await query('DELETE FROM otp_verifications WHERE id = $1', [otpId]);
  } catch (err) {
    logger.warn({ err }, 'Could not remove an undelivered OTP');
  }
}

/**
 * Stores the hash of a fresh code and sends the code by SMS. Succeeds only when
 * both happened; otherwise throws, and nothing reports "sent". The code is
 * never logged or returned.
 */
async function issueOtp(phone: string): Promise<void> {
  if (!toE164(phone)) {
    throw new ValidationError('Enter a valid mobile number.');
  }

  const otpCode = genNumericOTP(6);
  let otpId: string | undefined;
  try {
    const otpHash = await argon2.hash(otpCode, {
      timeCost: 2,
      memoryCost: 15360,
    });
    const row = await queryOne<{ id: string }>(
      `INSERT INTO otp_verifications (phone, otp_hash, purpose, expires_at)
       VALUES ($1, $2, 'login', NOW() + make_interval(mins => $3))
       RETURNING id`,
      [phone, otpHash, OTP_TTL_MINUTES],
    );
    otpId = row?.id;
  } catch (err) {
    // Never report "sent" for a code that cannot be verified.
    logger.error({ err }, 'Could not store OTP');
    throw new ServiceUnavailableError('Could not send the verification code. Please try again.');
  }

  try {
    await deliverOtp(phone, otpCode, OTP_TTL_MINUTES);
  } catch (err) {
    await retireUndeliveredOtp(otpId);
    throw err;
  }
}

export async function sendOtp(input: SendOtpInput): Promise<SendOtpResult> {
  const phone = input.phone.trim();
  await issueOtp(phone);

  return {
    success: true,
    message: 'OTP sent successfully',
    phone,
    expiresInSeconds: OTP_TTL_MINUTES * 60,
  };
}

export async function verifyOtp(
  input: VerifyOtpInput,
): Promise<VerifyOtpResult> {
  const phone = input.phone.trim();
  const code = input.code.trim();

  const digitsOnly = phone.replace(/\D/g, '');
  const last10 = digitsOnly.slice(-10);
  const phoneVariants = Array.from(
    new Set([
      phone,
      phone.replace(/\s+/g, ''),
      digitsOnly,
      last10,
      '0' + last10,
      '+91' + last10,
      '+91 ' + last10,
      '+91' + digitsOnly,
    ].filter(Boolean)),
  );

  let otpRecord: { id: string; otp_hash: string } | null = null;
  let isValidOtp = false;

  // A 6-digit code must only be guessable a few times: reject non-numeric input
  // outright, and retire each code after OTP_MAX_ATTEMPTS wrong guesses.
  if (!/^\d{4,8}$/.test(code)) {
    throw new UnauthorizedError(
      'Incorrect verification code. Please check and try again.',
    );
  }

  let candidateIds: string[] = [];

  try {
    const candidates = await query<{ id: string; otp_hash: string }>(
      `SELECT id, otp_hash
       FROM otp_verifications
       WHERE (phone = ANY($1) OR (length($2) >= 10 AND RIGHT(REGEXP_REPLACE(phone, '\\D', '', 'g'), 10) = $2))
         AND expires_at > NOW()
         AND consumed_at IS NULL
         AND attempt_count < $3
       ORDER BY created_at DESC
       LIMIT 5`,
      [phoneVariants, last10, OTP_MAX_ATTEMPTS],
    );
    candidateIds = candidates.map((c) => c.id);

    for (const candidate of candidates) {
      try {
        const match = await argon2.verify(candidate.otp_hash, code);
        if (match) {
          isValidOtp = true;
          otpRecord = candidate;
          break;
        }
      } catch {
        // If candidate.otp_hash is not valid argon2 hash, continue
      }
    }
  } catch (err) {
    logger.warn({ err }, 'Error querying otp_verifications during verifyOtp');
  }

  if (!isValidOtp || !otpRecord) {
    // Count the wrong guess against every live code for this number.
    if (candidateIds.length > 0) {
      try {
        await query(
          `UPDATE otp_verifications SET attempt_count = attempt_count + 1 WHERE id = ANY($1::uuid[])`,
          [candidateIds],
        );
      } catch (err) {
        logger.warn({ err }, 'Failed to record OTP attempt');
      }
    }
    throw new UnauthorizedError(
      'Incorrect verification code. Please check and try again.',
    );
  }

  // Consume atomically: of two concurrent requests with the same code, only one
  // wins, so a code can never be used twice.
  const consumed = await query<{ id: string }>(
    `UPDATE otp_verifications SET consumed_at = NOW()
      WHERE id = $1 AND consumed_at IS NULL
      RETURNING id`,
    [otpRecord.id],
  );
  if (consumed.length === 0) {
    throw new UnauthorizedError(
      'Incorrect verification code. Please check and try again.',
    );
  }


  interface UserOtpQueryResult {
    id: string;
    email: string;
    fullName: string;
    role: string;
    tokenVersion: number;
    mobileNumber: string;
    dob?: string | null;
    gender?: string | null;
    address?: string | null;
    heightCm?: number | null;
    weightKg?: number | null;
    maritalStatus?: string | null;
    bloodGroup?: string | null;
    profileImageUrl?: string | null;
    emergencyContacts?: unknown;
    basicMedicalInfo?: unknown;
    specialization?: string | null;
    specialtyId?: string | null;
    specialtyName?: string | null;
    contactPhone?: string | null;
    contactEmail?: string | null;
  }

  const requestedRole = input.role?.toLowerCase();

  /* The OTP is verified at this point, which is what makes linking safe. Only
     for the patient app: a doctor signing in must not touch patient records. */
  let linkedAccountId: string | null = null;
  if (requestedRole === 'patient') {
    try {
      linkedAccountId = await linkPatientAccount(phone);
    } catch (err) {
      logger.warn({ err }, 'Could not link patient account during verifyOtp');
    }
  }

  let user: UserOtpQueryResult | null = null;
  let patientRecord: any = null;

  try {
    patientRecord = await queryOne<any>(
      `SELECT id, name, phone, email, date_of_birth::text AS dob, date_of_birth::text AS date_of_birth, gender, address
       FROM patients
       WHERE phone = ANY($1)
          OR (length($2) >= 10 AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $2)
          OR (length($2) >= 10 AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $2)
       LIMIT 1`,
      [phoneVariants, last10],
    );
  } catch (err) {
    logger.warn({ err }, 'Error querying patients during verifyOtp');
  }

  try {
    user = await queryOne<UserOtpQueryResult>(
      `SELECT
         u.id,
         COALESCE(p.email, d.email, u.username) AS "email",
         COALESCE(p.name, d.name, u.username) AS "fullName",
         u.role,
         0 AS "tokenVersion",
         COALESCE(p.phone, d.phone, u.username) AS "mobileNumber",
         p.date_of_birth::text AS "dob",
         p.gender AS "gender",
         p.address AS "address",
         p.height_cm AS "heightCm",
         p.weight_kg AS "weightKg",
         p.marital_status AS "maritalStatus",
         p.blood_group AS "bloodGroup",
         p.profile_image_url AS "profileImageUrl",
         p.emergency_contacts AS "emergencyContacts",
         d.specialization AS "specialization",
         d.specialty_id::text AS "specialtyId",
         s.name AS "specialtyName",
         d.phone AS "contactPhone",
         d.email AS "contactEmail"
       FROM user_accounts u
       LEFT JOIN patients p ON p.user_account_id = u.id
       LEFT JOIN doctors d ON d.user_account_id = u.id
       LEFT JOIN specialties s ON s.id = d.specialty_id
       WHERE (
         u.username = ANY($1) OR
         p.phone = ANY($1) OR
         d.phone = ANY($1) OR
         (length($2) >= 10 AND (
           RIGHT(REGEXP_REPLACE(COALESCE(p.phone, ''), '\\\D', '', 'g'), 10) = $2 OR
           RIGHT(REGEXP_REPLACE(COALESCE(d.phone, ''), '\\\D', '', 'g'), 10) = $2 OR
           RIGHT(REGEXP_REPLACE(COALESCE(u.username, ''), '\\\D', '', 'g'), 10) = $2
         ))
         OR u.id::text = $4
      )
       ORDER BY (
         CASE
           WHEN u.id::text = $4 THEN -1
           WHEN $3 = 'doctor' AND (LOWER(COALESCE(u.role, '')) = 'doctor' OR d.id IS NOT NULL) THEN 0
           WHEN $3 = 'patient' AND (LOWER(COALESCE(u.role, '')) = 'patient' OR p.id IS NOT NULL) THEN 0
           ELSE 1
         END
       ) ASC
       LIMIT 1`,
      [phoneVariants, last10, requestedRole || '', linkedAccountId],
    );
  } catch (err) {
    logger.warn({ err }, 'Error querying user by phone during verifyOtp');
  }

  // CASE 1: NO patient record at all
  if (!patientRecord && !user) {
    return {
      success: true,
      user_exists: false,
      is_new_user: true,
      isNewUser: true,
      verificationToken: signAccessToken({ sub: "temp_" + phone, email: phone + "@patient.app", role: "patient", tokenVersion: 0, tenantId: await resolveHomeTenantId() }),
      phone,
      message: 'Patient not found, contact admin',
    };
  }

  const userId = user?.id || patientRecord?.id || 'usr_' + Date.now();
  const rawRole = user?.role?.toLowerCase() ?? requestedRole ?? 'patient';
  const userRole = (rawRole === 'doctor' || (user?.specialization && !patientRecord) ? 'doctor' : 'patient') as UserRole;
  const token = signAccessToken({
    sub: userId,
    email: user?.email || patientRecord?.email || `${userId}@patient.app`,
    role: userRole,
    tokenVersion: user?.tokenVersion ?? 0,
    tenantId: await resolveHomeTenantId(),
  });

  await createUserSession(userId);
  // First-login welcome email: async, once per account, never affects login.
  scheduleOnboardingEmail({ userId, role: userRole, loginMethod: 'otp' });

  const dobVal = patientRecord?.date_of_birth || patientRecord?.dob || user?.dob;
  const genderVal = patientRecord?.gender || user?.gender;
  const addressVal = patientRecord?.address || user?.address;
  const isProfileIncomplete = !dobVal || !genderVal || !addressVal;

  const patientPayload = {
    id: patientRecord?.id || user?.id,
    name: patientRecord?.name || user?.fullName || '',
    phone: patientRecord?.phone || user?.mobileNumber || phone,
    address: addressVal || '',
    gender: genderVal || '',
    date_of_birth: dobVal || '',
    dob: dobVal || '',
  };

  const prefilledProfile = {
    fullName: patientPayload.name,
    email: user?.email || patientRecord?.email || '',
    phone: patientPayload.phone,
    address: patientPayload.address,
    gender: patientPayload.gender,
    dob: patientPayload.dob,
  };

  // CASE 2: Patient record EXISTS but incomplete (missing additional data)
  if (isProfileIncomplete) {
    return {
      success: true,
      user_exists: true,
      is_profile_complete: false,
      is_new_user: false,
      isNewUser: false,
      token,
      verificationToken: 'vtoken_' + Date.now(),
      patient: patientPayload,
      prefilledProfile,
      user: {
        id: userId,
        phone: patientPayload.phone,
        fullName: patientPayload.name,
        email: user?.email || patientRecord?.email,
        dob: dobVal ?? undefined,
        gender: genderVal ?? undefined,
        role: userRole,
      },
    };
  }

  // CASE 3: Patient record EXISTS and is COMPLETE
  return {
    success: true,
    user_exists: true,
    is_profile_complete: true,
    is_new_user: false,
    isNewUser: false,
    token,
    verificationToken: 'vtoken_' + Date.now(),
    patient: patientPayload,
    prefilledProfile,
    user: {
      id: userId,
      phone: patientPayload.phone,
      fullName: patientPayload.name,
      email: user?.email || patientRecord?.email,
      dob: dobVal ?? undefined,
      gender: genderVal ?? undefined,
      role: userRole,
    },
  };
}

export async function registerPatient(
  input: RegisterPatientInput,
): Promise<RegisterPatientResult> {
  const phone = input.phone.trim();
  const profile = input.profile;

  /* Patient logins are Indian mobiles only (see findOrCreatePatientAccount).
     Say so up front instead of failing later with a half-made account. */
  if (!toMobile(phone)) {
    throw new ValidationError('Enter a valid Indian mobile number.');
  }

  const accountId = await findOrCreatePatientAccount(phone);
  const user = accountId
    ? await queryOne<{
        id: string;
        email: string;
        fullName: string;
        role: string;
        tokenVersion: number;
      }>(
        `SELECT id, username AS "email", username AS "fullName", role, 0 AS "tokenVersion"
         FROM user_accounts
         WHERE id = $1`,
        [accountId],
      )
    : null;
  /* Every form of this number is taken by a doctor's login. Never fall back
     to an id that exists nowhere: the app would hold a token for nobody. */
  if (!user) {
    throw new ConflictError(
      'This mobile number cannot be registered. Please contact the clinic.',
    );
  }

  const normalizedGender = profile.gender
    ? profile.gender.toLowerCase() === 'female'
      ? 'female'
      : profile.gender.toLowerCase() === 'male'
        ? 'male'
        : 'other'
    : 'other';

  // Not caught: registration succeeds only once the patient record exists.
  await query(
    `INSERT INTO patients (user_account_id, name, date_of_birth, gender, phone, email)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_account_id) DO UPDATE
     SET name = EXCLUDED.name,
         date_of_birth = EXCLUDED.date_of_birth,
         gender = EXCLUDED.gender,
         updated_at = now()`,
    [
      user.id,
      profile.fullName,
      profile.dob ?? null,
      normalizedGender,
      toStoredPhone(phone),
      profile.email ?? null,
    ],
  );

  if (input.consents.records) {
    try {
      await query(
        `INSERT INTO user_consents (user_id, consent_type, version) VALUES ($1, 'records', '1.0')`,
        [user.id],
      );
    } catch (err) {
      logger.error({ err }, 'Could not record patient consent during registration');
    }
  }

  await createUserSession(user.id);
  const token = signAccessToken({
    sub: user.id,
    email: user.email || `${user.id}@patient.app`,
    role: 'patient',
    tokenVersion: user.tokenVersion ?? 0,
    tenantId: await resolveHomeTenantId(),
  });

  return {
    token,
    user: {
      id: user.id,
      phone,
      fullName: profile.fullName,
      email: profile.email,
      dob: profile.dob,
      gender: profile.gender,
      role: 'patient',
    },
  };
}

export async function logout(userId: string): Promise<void> {
  try {
    await query(
      `UPDATE user_sessions
       SET revoked_at = NOW()
       WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId],
    );
  } catch (err) {
    logger.warn({ err }, 'Error revoking user session record in db');
  }
  await usersRepository.incrementTokenVersion(userId);
}

export async function revokeAllSessions(userId: string): Promise<void> {
  const revoked = await usersRepository.incrementTokenVersion(userId);
  if (!revoked) {
    throw new NotFoundError('User');
  }
}

export async function createUserSession(
  userId: string,
  deviceId?: string,
): Promise<void> {
  try {
    // Check if user exists in users table first to avoid noisy foreign key error logs
    const userRes = await query('SELECT id FROM users WHERE id = $1', [userId]);
    if (userRes.length === 0) {
      logger.debug('Skipped creating user session because user_id is not in users table (doctor account).');
      return;
    }

    await query(
      `INSERT INTO user_sessions (user_id, device_id, refresh_token_hash, expires_at)
       VALUES ($1, $2, $3, NOW() + INTERVAL '30 days')`,
      [userId, deviceId ?? 'mobile_app', `session_${Date.now()}`],
    );
  } catch (err: any) {
    logger.warn({ err }, 'Could not insert user_session record into db');
  }
}

export interface UserSessionRecord {
  id: string;
  userId: string;
  deviceId: string | null;
  issuedAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export async function getActiveSessions(
  userId: string,
): Promise<UserSessionRecord[]> {
  try {
    const rows = await query<UserSessionRecord>(
      `SELECT id, user_id AS "userId", device_id AS "deviceId", issued_at AS "issuedAt", expires_at AS "expiresAt", revoked_at AS "revokedAt"
       FROM user_sessions
       WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()
       ORDER BY issued_at DESC`,
      [userId],
    );
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    logger.warn({ err }, 'Error fetching active user sessions');
    return [];
  }
}

export async function revokeSession(
  userId: string,
  sessionId: string,
): Promise<boolean> {
  try {
    await query(
      `UPDATE user_sessions
       SET revoked_at = NOW()
       WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      [sessionId, userId],
    );
    return true;
  } catch (err) {
    logger.warn({ err }, 'Error revoking user session');
    return false;
  }
}

/**
 * Issues a login code for the doctor or patient app: stored as a hash and sent
 * by SMS. Throws when either step fails, so the caller never reports "sent"
 * for a code that did not go out.
 */
export async function requestOtp(input: RequestOtpInput): Promise<void> {
  const { phone, app } = input;

  if (app === 'doctor') {
    const doctor = await doctorsService.getDoctorByPhone(phone);
    if (!doctor) {
      throw new NotFoundError('Doctor account not found');
    }
  }

  await issueOtp(phone.trim());
}
