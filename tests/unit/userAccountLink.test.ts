import { describe, expect, it, vi } from 'vitest';

import { ConflictError, ValidationError } from '@/http/errors.js';
import {
  accountLinkConflict,
  validateEntityUserAccountLink,
} from '@/modules/user_accounts/userAccountLink.js';

function mockPoolClient(responses: Array<{ rows: any[] }>) {
  let callIndex = 0;
  return {
    query: vi.fn().mockImplementation(async () => {
      const next = responses[callIndex] ?? { rows: [] };
      callIndex += 1;
      return next;
    }),
  } as any;
}

describe('validateEntityUserAccountLink', () => {
  it('requires a user account when creating a Doctor or Patient record', async () => {
    const client = mockPoolClient([]);
    await expect(
      validateEntityUserAccountLink(client, {
        userAccountId: null,
        required: true,
        expectedRole: 'DOCTOR',
        entityTable: 'doctors',
        entityLabel: 'doctor',
      }),
    ).rejects.toThrow(ValidationError);

    await expect(
      validateEntityUserAccountLink(client, {
        userAccountId: '',
        required: true,
        expectedRole: 'PATIENT',
        entityTable: 'patients',
        entityLabel: 'patient',
      }),
    ).rejects.toThrow(ValidationError);
  });

  it('allows updating a legacy record without user_account_id when not required', async () => {
    const client = mockPoolClient([]);
    await expect(
      validateEntityUserAccountLink(client, {
        userAccountId: null,
        required: false,
        expectedRole: 'DOCTOR',
        entityTable: 'doctors',
        entityLabel: 'doctor',
        excludeEntityId: 'doc-1',
      }),
    ).resolves.toBeUndefined();
    expect(client.query).not.toHaveBeenCalled();
  });

  it('rejects non-existent, inactive, or wrong-role user accounts', async () => {
    const missingClient = mockPoolClient([{ rows: [] }]);
    await expect(
      validateEntityUserAccountLink(missingClient, {
        userAccountId: 'usr-missing',
        required: true,
        expectedRole: 'DOCTOR',
        entityTable: 'doctors',
        entityLabel: 'doctor',
      }),
    ).rejects.toThrow(/does not exist/i);

    const wrongRoleClient = mockPoolClient([
      { rows: [{ id: 'usr-pat', role: 'PATIENT', status: 'ACTIVE' }] },
    ]);
    await expect(
      validateEntityUserAccountLink(wrongRoleClient, {
        userAccountId: 'usr-pat',
        required: true,
        expectedRole: 'DOCTOR',
        entityTable: 'doctors',
        entityLabel: 'doctor',
      }),
    ).rejects.toThrow(/DOCTOR role/i);

    const inactiveClient = mockPoolClient([
      { rows: [{ id: 'usr-doc', role: 'DOCTOR', status: 'INACTIVE' }] },
    ]);
    await expect(
      validateEntityUserAccountLink(inactiveClient, {
        userAccountId: 'usr-doc',
        required: true,
        expectedRole: 'DOCTOR',
        entityTable: 'doctors',
        entityLabel: 'doctor',
      }),
    ).rejects.toThrow(/must be active/i);
  });

  it('rejects duplicate linking when a user account is already linked to another Doctor or Patient', async () => {
    const duplicateClient = mockPoolClient([
      { rows: [{ id: 'usr-pat-1', role: 'Patient', status: 'ACTIVE' }] },
      { rows: [{ id: 'pat-existing' }] },
    ]);
    await expect(
      validateEntityUserAccountLink(duplicateClient, {
        userAccountId: 'usr-pat-1',
        required: true,
        expectedRole: 'PATIENT',
        entityTable: 'patients',
        entityLabel: 'patient',
      }),
    ).rejects.toThrow(ConflictError);
  });

  it('accepts an active unlinked user account matching case-insensitively (e.g. Patient / Doctor)', async () => {
    const validClient = mockPoolClient([
      { rows: [{ id: 'usr-pat-2', role: 'Patient', status: 'ACTIVE' }] },
      { rows: [] },
    ]);
    await expect(
      validateEntityUserAccountLink(validClient, {
        userAccountId: 'usr-pat-2',
        required: true,
        expectedRole: 'PATIENT',
        entityTable: 'patients',
        entityLabel: 'patient',
      }),
    ).resolves.toBeUndefined();
  });
});


describe('accountLinkConflict', () => {
  const uniqueViolation = (constraint: string) =>
    Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
      constraint,
      detail: 'Key (user_account_id)=(11111111-1111-4111-8111-111111111111) already exists.',
    });

  it('turns a concurrent second link, stopped by the unique index, into a conflict', () => {
    for (const [constraint, label] of [
      ['doctors_user_account_id_key', 'doctor'],
      ['uq_patients_user_account_id', 'patient'],
    ] as const) {
      const mapped = accountLinkConflict(uniqueViolation(constraint), label);
      expect(mapped).toBeInstanceOf(ConflictError);
      expect((mapped as Error).message).toBe(
        `This user account is already linked to another ${label} record.`,
      );
    }
  });

  it('leaves every other error unchanged', () => {
    const otherUnique = Object.assign(new Error('dup'), {
      code: '23505',
      constraint: 'doctors_email_key',
      detail: 'Key (email)=(a@b.c) already exists.',
    });
    const plain = new Error('boom');
    expect(accountLinkConflict(otherUnique, 'doctor')).toBe(otherUnique);
    expect(accountLinkConflict(plain, 'doctor')).toBe(plain);
    expect(accountLinkConflict(undefined, 'doctor')).toBeUndefined();
  });
});
