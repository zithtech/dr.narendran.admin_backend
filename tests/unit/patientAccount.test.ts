import { beforeEach, describe, expect, it, vi } from 'vitest';

const { tx } = vi.hoisted(() => ({
  tx: { query: vi.fn(), queryOne: vi.fn() },
}));
vi.mock('@/db/query.js', () => ({
  withTransaction: (fn: (client: typeof tx) => unknown) => fn(tx),
}));

import { linkPatientAccount } from '@/modules/auth/patientAccount.js';

interface Account {
  id: string;
  active: boolean;
  linked: boolean;
}

function givenDatabase(
  patients: { id: string; user_account_id: string | null }[],
  accounts: Account[] = [],
): void {
  tx.query.mockImplementation((sql: string) =>
    Promise.resolve(
      sql.includes('FOR UPDATE')
        ? patients
        : sql.includes('FROM user_accounts')
          ? accounts
          : [],
    ),
  );
}

const updates = (): unknown[][] =>
  tx.query.mock.calls.filter(([sql]) => String(sql).includes('UPDATE patients'));

beforeEach(() => {
  vi.resetAllMocks();
});

describe('linkPatientAccount', () => {
  it('links an unlinked patient to their existing login', async () => {
    givenDatabase(
      [{ id: 'pat-1', user_account_id: null }],
      [{ id: 'acc-1', active: true, linked: false }],
    );

    await expect(linkPatientAccount('+91 63821 23756')).resolves.toBe('acc-1');
    expect(updates()[0]?.[1]).toEqual(['acc-1', 'pat-1']);
    expect(tx.queryOne).not.toHaveBeenCalled();
  });

  it('creates a login under another username when a doctor has the number', async () => {
    givenDatabase([{ id: 'pat-1', user_account_id: null }]);
    tx.queryOne.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'new' });

    await expect(linkPatientAccount('6382123756')).resolves.toBe('new');
    expect(tx.queryOne.mock.calls.map(([, params]) => params[0])).toEqual([
      '6382123756',
      '+916382123756',
    ]);
  });

  it('returns the login of an already linked patient without changes', async () => {
    givenDatabase([{ id: 'pat-1', user_account_id: 'acc-1' }]);

    await expect(linkPatientAccount('6382123756')).resolves.toBe('acc-1');
    expect(updates()).toHaveLength(0);
  });

  it.each([
    [
      'several patients share the number',
      [
        { id: 'pat-1', user_account_id: null },
        { id: 'pat-2', user_account_id: null },
      ],
      [],
    ],
    [
      'the only login is deactivated',
      [{ id: 'pat-1', user_account_id: null }],
      [{ id: 'acc-1', active: false, linked: false }],
    ],
    [
      'the only login belongs to another patient',
      [{ id: 'pat-1', user_account_id: null }],
      [{ id: 'acc-1', active: true, linked: true }],
    ],
  ])('links nothing when %s', async (_reason, patients, accounts) => {
    givenDatabase(patients, accounts);

    await expect(linkPatientAccount('6382123756')).resolves.toBeNull();
    expect(updates()).toHaveLength(0);
    expect(tx.queryOne).not.toHaveBeenCalled();
  });
});
