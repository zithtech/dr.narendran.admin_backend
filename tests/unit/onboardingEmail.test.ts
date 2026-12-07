import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/modules/onboarding/onboardingEmail.repository.js');
vi.mock('@/modules/onboarding/onboardingEmail.mailer.js');
vi.mock('@/modules/settings/settings.service.js', () => ({
  settingsService: { getSettings: vi.fn().mockResolvedValue(null) },
}));

import { sendOnboardingMail } from '@/modules/onboarding/onboardingEmail.mailer.js';
import type {
  AccountSource,
  OnboardingAccount,
  OnboardingRecord,
  OnboardingStatus,
} from '@/modules/onboarding/onboardingEmail.repository.js';
import * as repository from '@/modules/onboarding/onboardingEmail.repository.js';
import {
  MAX_ATTEMPTS,
  processOnboardingEmail,
  resolvePortalUrl,
  retryDelaySeconds,
  scheduleOnboardingEmail,
} from '@/modules/onboarding/onboardingEmail.service.js';
import {
  generateOnboardingEmailHtml,
  generateOnboardingEmailText,
  onboardingEmailSubject,
  onboardingRoleCategory,
} from '@/templates/onboardingEmail.js';

/* In-memory stand-in for user_onboarding_emails that follows the same rules
   as the SQL: the unique key ignores a second insert, and the claim is a
   single synchronous check-and-set, as the row-locked UPDATE is. */
interface Row {
  id: string;
  status: OnboardingStatus;
  attempts: number;
  recipientEmail: string | null;
  nextAttemptAt: number | null;
  lastError: string | null;
}

let rows: Map<string, Row>;
let accounts: Map<string, OnboardingAccount>;
let now: number;

const key = (source: AccountSource, id: string) => `${source}:${id}`;
const snapshot = (row: Row): OnboardingRecord => ({
  id: row.id,
  status: row.status,
  attempts: row.attempts,
  recipientEmail: row.recipientEmail,
});
const tick = () => new Promise(resolve => setImmediate(resolve));

function installFakeRepository() {
  vi.mocked(repository.findAccountById).mockImplementation(async id => {
    await tick();
    return accounts.get(id) ?? null;
  });
  vi.mocked(repository.findRecord).mockImplementation(async (source, id) => {
    await tick();
    const row = rows.get(key(source, id));
    return row ? snapshot(row) : null;
  });
  vi.mocked(repository.insertPending).mockImplementation(async (source, id, email) => {
    await tick();
    if (!rows.has(key(source, id))) {
      rows.set(key(source, id), {
        id: key(source, id),
        status: 'PENDING',
        attempts: 0,
        recipientEmail: email,
        nextAttemptAt: null,
        lastError: null,
      });
    }
  });
  vi.mocked(repository.claimForSending).mockImplementation(async (source, id, email, maxAttempts) => {
    await tick();
    const row = rows.get(key(source, id));
    if (!row) return null;
    const due = row.nextAttemptAt === null || row.nextAttemptAt <= now;
    if (row.attempts >= maxAttempts) return null;
    if (!((row.status === 'PENDING' || row.status === 'FAILED') && due)) return null;
    row.status = 'SENDING';
    row.attempts += 1;
    row.recipientEmail = email;
    return snapshot(row);
  });
  vi.mocked(repository.markSent).mockImplementation(async recordId => {
    await tick();
    const row = [...rows.values()].find(r => r.id === recordId);
    if (row?.status === 'SENDING') {
      row.status = 'SENT';
      row.lastError = null;
    }
  });
  vi.mocked(repository.markFailed).mockImplementation(async (recordId, error, retryIn) => {
    await tick();
    const row = [...rows.values()].find(r => r.id === recordId);
    if (row?.status === 'SENDING') {
      row.status = 'FAILED';
      row.lastError = error;
      row.nextAttemptAt = now + retryIn * 1000;
    }
  });
}

const NEW_DOCTOR: OnboardingAccount = {
  source: 'user_accounts',
  id: 'ua-doctor-1',
  email: 'priya.doctor@example.com',
  name: 'Dr. Priya Raman',
  username: 'priya.doctor@example.com',
  role: 'DOCTOR',
};

beforeEach(() => {
  vi.resetAllMocks();
  rows = new Map();
  accounts = new Map([[NEW_DOCTOR.id, NEW_DOCTOR]]);
  now = Date.now();
  installFakeRepository();
  vi.mocked(sendOnboardingMail).mockResolvedValue(undefined);
});

describe('onboarding email: first login', () => {
  it('sends the welcome email on the first successful login and records it as SENT', async () => {
    const outcome = await processOnboardingEmail({
      userId: NEW_DOCTOR.id,
      role: 'DOCTOR',
      loginIdentifier: 'priya.doctor@example.com',
    });

    expect(outcome).toBe('SENT');
    expect(sendOnboardingMail).toHaveBeenCalledTimes(1);
    const mail = vi.mocked(sendOnboardingMail).mock.calls[0]![0];
    expect(mail.to).toBe('priya.doctor@example.com');
    expect(mail.subject).toBe('Welcome to Dr. Narendran HMS');
    expect(mail.html).toContain('Dr. Priya Raman');
    expect(mail.html).toContain('Your role: Doctor');
    expect(rows.get('user_accounts:ua-doctor-1')?.status).toBe('SENT');
  });

  it('does not send again on later logins', async () => {
    await processOnboardingEmail({ userId: NEW_DOCTOR.id });
    const second = await processOnboardingEmail({ userId: NEW_DOCTOR.id });
    const third = await processOnboardingEmail({ userId: NEW_DOCTOR.id });

    expect(second).toBe('ALREADY_HANDLED');
    expect(third).toBe('ALREADY_HANDLED');
    expect(sendOnboardingMail).toHaveBeenCalledTimes(1);
  });

  it('sends exactly one email when the first login happens concurrently', async () => {
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () => processOnboardingEmail({ userId: NEW_DOCTOR.id })),
    );

    expect(sendOnboardingMail).toHaveBeenCalledTimes(1);
    expect(outcomes.filter(o => o === 'SENT')).toHaveLength(1);
    expect(rows.size).toBe(1);
  });

  it('never emails accounts that existed before the feature (SKIPPED by the migration)', async () => {
    rows.set('user_accounts:ua-doctor-1', {
      id: 'user_accounts:ua-doctor-1',
      status: 'SKIPPED',
      attempts: 0,
      recipientEmail: null,
      nextAttemptAt: null,
      lastError: 'Existing account before onboarding emails were introduced',
    });

    expect(await processOnboardingEmail({ userId: NEW_DOCTOR.id })).toBe('ALREADY_HANDLED');
    expect(sendOnboardingMail).not.toHaveBeenCalled();
  });

  it('does nothing for an id that is not a known account', async () => {
    expect(await processOnboardingEmail({ userId: 'usr_123' })).toBe('UNKNOWN_ACCOUNT');
    expect(repository.insertPending).not.toHaveBeenCalled();
    expect(sendOnboardingMail).not.toHaveBeenCalled();
  });

  it('does not record or send when the account has no registered email, so a later login can still send', async () => {
    accounts.set('ua-staff', { ...NEW_DOCTOR, id: 'ua-staff', email: 'reception01', username: 'reception01' });

    expect(await processOnboardingEmail({ userId: 'ua-staff' })).toBe('NO_EMAIL');
    expect(rows.size).toBe(0);
    expect(sendOnboardingMail).not.toHaveBeenCalled();

    accounts.set('ua-staff', { ...NEW_DOCTOR, id: 'ua-staff', email: 'reception@example.com', username: 'reception01' });
    expect(await processOnboardingEmail({ userId: 'ua-staff' })).toBe('SENT');
  });
});

describe('onboarding email: delivery failures', () => {
  it('marks a failed send as FAILED (not SENT) and retries on a later login once the back-off has passed', async () => {
    vi.mocked(sendOnboardingMail).mockRejectedValueOnce(new Error('SMTP connection timeout'));

    expect(await processOnboardingEmail({ userId: NEW_DOCTOR.id })).toBe('FAILED');
    const row = rows.get('user_accounts:ua-doctor-1')!;
    expect(row.status).toBe('FAILED');
    expect(row.lastError).toBe('SMTP connection timeout');
    expect(repository.markSent).not.toHaveBeenCalled();

    // Login again before the back-off: no retry yet.
    expect(await processOnboardingEmail({ userId: NEW_DOCTOR.id })).toBe('NOT_CLAIMED');
    expect(sendOnboardingMail).toHaveBeenCalledTimes(1);

    // After the back-off the next login retries and succeeds.
    now += retryDelaySeconds(1) * 1000 + 1;
    expect(await processOnboardingEmail({ userId: NEW_DOCTOR.id })).toBe('SENT');
    expect(row.status).toBe('SENT');
    expect(row.attempts).toBe(2);
    expect(sendOnboardingMail).toHaveBeenCalledTimes(2);
  });

  it('stops retrying after the maximum number of attempts', async () => {
    vi.mocked(sendOnboardingMail).mockRejectedValue(new Error('550 mailbox unavailable'));

    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) {
      await processOnboardingEmail({ userId: NEW_DOCTOR.id });
      now += 7 * 60 * 60 * 1000;
    }

    expect(sendOnboardingMail).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(rows.get('user_accounts:ua-doctor-1')?.status).toBe('FAILED');
  });

  it('backs off exponentially with a cap', () => {
    expect(retryDelaySeconds(1)).toBe(300);
    expect(retryDelaySeconds(2)).toBe(600);
    expect(retryDelaySeconds(3)).toBe(1200);
    expect(retryDelaySeconds(20)).toBe(6 * 60 * 60);
  });
});

describe('onboarding email: login hook', () => {
  it('is a synchronous no-throw call that does not run work under test', () => {
    expect(() => scheduleOnboardingEmail({ userId: NEW_DOCTOR.id })).not.toThrow();
    expect(scheduleOnboardingEmail({ userId: NEW_DOCTOR.id })).toBeUndefined();
    expect(repository.findAccountById).not.toHaveBeenCalled();
  });

  it('only links to an origin that CORS already allows', () => {
    // CORS_ORIGINS is empty in the test env, so an arbitrary Origin is ignored.
    expect(resolvePortalUrl('https://evil.example')).toBe('http://localhost:5173');
  });
});

describe('onboarding email template', () => {
  const base = {
    name: 'Anitha Kumar',
    portalUrl: 'https://hms.example.com',
    loginIdentifier: 'anitha@example.com',
  };

  it('has HMS branding, greeting, platform intro, sign-in steps, CTA and footer', () => {
    const html = generateOnboardingEmailHtml({ ...base, role: 'ADMIN', supportEmail: 'support@example.com' });

    expect(html).toContain('Dr. Narendran HMS');
    expect(html).toContain('Clinical Management &amp; Practitioner Portal');
    expect(html).toContain('Welcome Aboard');
    expect(html).toContain('Anitha Kumar');
    expect(html).toContain('hospital management platform');
    expect(html).toContain('How to sign in');
    expect(html).toContain('Sign in with your email or username: anitha@example.com');
    expect(html).toContain('href="https://hms.example.com"');
    expect(html).toContain('Go to Dr. Narendran HMS');
    expect(html).toContain('mailto:support@example.com');
    expect(html).toContain(`© ${new Date().getFullYear()}`.replace('©', '&copy;'));
    expect(html).toContain('name="viewport"');
  });

  it.each([
    ['SUPER_ADMIN', 'Super Administrator', 'Configure roles and module permissions'],
    ['ADMIN', 'Administrator', 'Manage doctors, staff, patients and branches'],
    ['DOCTOR', 'Doctor', 'patient timelines and medical records'],
    ['patient', 'Patient', 'Book and track your appointments'],
    ['RECEPTIONIST', 'Receptionist', 'modules your role has been granted'],
  ])('adapts features to the %s role', (role, label, feature) => {
    const html = generateOnboardingEmailHtml({ ...base, role });
    expect(html).toContain(`Your role: ${label}`);
    expect(html).toContain(feature);
  });

  it('describes OTP sign-in for mobile users without naming any code', () => {
    const text = generateOnboardingEmailText({ ...base, role: 'patient', loginMethod: 'otp', loginIdentifier: null });
    expect(text).toContain('Enter your registered mobile number');
    expect(text).not.toMatch(/\b\d{6}\b/);
  });

  it('never carries credentials, and escapes user-supplied values', () => {
    const html = generateOnboardingEmailHtml({
      ...base,
      name: '<script>alert(1)</script>',
      role: 'DOCTOR',
    });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html.toLowerCase()).not.toMatch(/password:\s|token=|otp:\s/);
  });

  it('falls back to a generic greeting and default branding', () => {
    const text = generateOnboardingEmailText({ portalUrl: 'https://hms.example.com' });
    expect(text).toContain('Hello Valued User');
    expect(text).toContain('Your role: Staff Member');
    expect(onboardingEmailSubject(null)).toBe('Welcome to Dr. Narendran HMS');
  });

  it('maps stored role spellings to the right audience', () => {
    expect(onboardingRoleCategory('Super Admin')).toBe('admin');
    expect(onboardingRoleCategory('doctor')).toBe('doctor');
    expect(onboardingRoleCategory('PATIENT')).toBe('patient');
    expect(onboardingRoleCategory('Nurse')).toBe('staff');
    expect(onboardingRoleCategory(null)).toBe('staff');
  });
});
