import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  calls: [] as { sql: string; params: unknown[] }[],
}));

vi.mock('@/db/pool.js', () => ({
  pool: {
    query: vi.fn((sql: string, params: unknown[] = []) => {
      db.calls.push({ sql, params });
      return Promise.resolve({ rows: db.rows });
    }),
  },
}));

import { ValidationError } from '@/http/errors.js';
import { listLinkableUserAccounts } from '@/modules/user_accounts/userAccountLink.js';

const account = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  username: `user-${id}`,
  role: 'PATIENT',
  status: 'ACTIVE',
  linkable: true,
  is_own: false,
  ...over,
});
const PATIENT_ID = '22222222-2222-4222-8222-222222222222';

describe('linkable user accounts for the Doctor and Patient forms', () => {
  beforeEach(() => {
    db.calls = [];
    db.rows = [];
  });

  it('offers only active accounts of the role that no other record uses', async () => {
    db.rows = [account('a'), account('b', { linkable: false })];
    const result = await listLinkableUserAccounts('PATIENT', 'patients');
    expect(result).toEqual({
      accounts: [{ id: 'a', username: 'user-a', role: 'PATIENT', status: 'ACTIVE' }],
      total_active: 2,
    });
    expect(db.calls[0]?.params).toEqual(['PATIENT', null, 'patients']);
  });

  it("keeps the edited record's own account, even when it is no longer active", async () => {
    db.rows = [account('own', { status: 'INACTIVE', linkable: false, is_own: true })];
    const result = await listLinkableUserAccounts('PATIENT', 'patients', PATIENT_ID);
    expect(result.accounts.map((a) => a.id)).toEqual(['own']);
    expect(result.total_active).toBe(0);
    expect(db.calls[0]?.params).toEqual(['PATIENT', PATIENT_ID, 'patients']);
  });

  it('returns only the fields the picker shows', async () => {
    db.rows = [account('a', { password_hash: 'x', email: 'secret@x.test' })];
    const [first] = (await listLinkableUserAccounts('DOCTOR', 'doctors')).accounts;
    expect(Object.keys(first ?? {}).sort()).toEqual(['id', 'role', 'status', 'username']);
  });

  it('rejects an editing id that is not a record id', async () => {
    await expect(listLinkableUserAccounts('DOCTOR', 'doctors', "1' OR '1'='1")).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(db.calls).toHaveLength(0);
  });
});
