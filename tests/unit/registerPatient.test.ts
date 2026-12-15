import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/modules/users/users.repository.js');
vi.mock('@/modules/onboarding/onboardingEmail.service.js', () => ({
  scheduleOnboardingEmail: vi.fn(),
}));
vi.mock('@/db/query.js', () => ({
  query: vi.fn(),
  queryOne: vi.fn(),
}));
vi.mock('@/modules/auth/patientAccount.js', () => ({
  findOrCreatePatientAccount: vi.fn(),
  linkPatientAccount: vi.fn(),
}));

import { query, queryOne } from '@/db/query.js';
import { ConflictError, ValidationError } from '@/http/errors.js';
import { registerPatient } from '@/modules/auth/auth.service.js';
import { findOrCreatePatientAccount } from '@/modules/auth/patientAccount.js';

const account = {
  id: 'acc-1',
  email: '6382123756',
  fullName: '6382123756',
  role: 'PATIENT',
  tokenVersion: 0,
};

function input(phone: string) {
  return {
    phone,
    profile: { fullName: 'Asha', gender: 'female' as const },
    consents: { records: true },
  } as Parameters<typeof registerPatient>[0];
}

const patientInserts = (): unknown[][] =>
  vi
    .mocked(query)
    .mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO patients'));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(query).mockResolvedValue([]);
});

describe('registerPatient', () => {
  it('registers an Indian mobile against its persisted login', async () => {
    vi.mocked(findOrCreatePatientAccount).mockResolvedValue('acc-1');
    vi.mocked(queryOne).mockResolvedValue(account);

    const result = await registerPatient(input('+91 63821 23756'));

    expect(result.user.id).toBe('acc-1');
    expect(patientInserts()[0]?.[1]).toEqual(
      expect.arrayContaining(['acc-1', '6382123756']),
    );
  });

  it.each(['+65 6382 1237', '+1 638 212 3756', '044 2829 0250'])(
    'rejects %j, which cannot sign in, before creating anything',
    async (phone) => {
      await expect(registerPatient(input(phone))).rejects.toBeInstanceOf(
        ValidationError,
      );
      expect(findOrCreatePatientAccount).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    },
  );

  it('fails instead of inventing an id when no login can be created', async () => {
    vi.mocked(findOrCreatePatientAccount).mockResolvedValue(null);

    await expect(registerPatient(input('6382123756'))).rejects.toBeInstanceOf(
      ConflictError,
    );
    expect(patientInserts()).toHaveLength(0);
  });

  it('fails when the login lookup fails', async () => {
    vi.mocked(findOrCreatePatientAccount).mockRejectedValue(new Error('db down'));

    await expect(registerPatient(input('6382123756'))).rejects.toThrow('db down');
    expect(patientInserts()).toHaveLength(0);
  });

  it('fails when the patient record cannot be saved', async () => {
    vi.mocked(findOrCreatePatientAccount).mockResolvedValue('acc-1');
    vi.mocked(queryOne).mockResolvedValue(account);
    vi.mocked(query).mockImplementation((sql: string) =>
      sql.includes('INSERT INTO patients')
        ? Promise.reject(new Error('insert failed'))
        : Promise.resolve([]),
    );

    await expect(registerPatient(input('6382123756'))).rejects.toThrow(
      'insert failed',
    );
  });
});
