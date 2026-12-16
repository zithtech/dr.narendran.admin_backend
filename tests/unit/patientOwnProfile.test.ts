import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { query, connect, uploadImage, deleteImage, resolveIds } = vi.hoisted(() => ({
  query: vi.fn(),
  connect: vi.fn(),
  uploadImage: vi.fn(),
  deleteImage: vi.fn(),
  resolveIds: vi.fn((id: string) => Promise.resolve([id, 'p1'])),
}));

vi.mock('@/db/pool.js', () => ({ pool: { query, connect } }));
vi.mock('@/modules/patients/patients.service.js', () => ({
  signProfileUrl: (url: string) => Promise.resolve(`${url}?signed`),
}));
vi.mock('@/modules/patients/patientProfileImage.service.js', () => ({
  uploadPatientProfileImage: uploadImage,
  deletePatientProfileImage: deleteImage,
}));
vi.mock('@/modules/patient_portal/patient_portal.service.js', () => ({
  patientPortalService: {
    resolveAllPatientIdentityIds: resolveIds,
  },
}));

import { ForbiddenError, NotFoundError, ValidationError } from '@/http/errors.js';
import { patientPortalController } from '@/modules/patient_portal/patient_portal.controller.js';
import { updateOwnProfileSchema } from '@/modules/patient_portal/patientOwnProfile.schema.js';
import { patientOwnProfileService } from '@/modules/patient_portal/patientOwnProfile.service.js';

const USER = 'u1';
const record = {
  id: 'p1',
  user_account_id: USER as string | null,
  name: 'Asha',
  phone: '9876543210',
  email: 'asha@x.test',
  date_of_birth: '1990-05-15',
  gender: 'FEMALE',
  marital_status: null,
  occupation: 'Nurse',
  address: '1 Old St, Chennai',
  address_line_1: '1 Old St',
  address_line_2: null,
  city: 'Chennai',
  state: null,
  pincode: null,
  emergency_contacts: [
    { name: 'Ravi', relation: 'Brother', phone: '9000000001' },
    { name: 'Second', relation: 'Aunt', phone: '9000000002' },
  ] as unknown,
  profile_image_url: 'https://s3/photo.jpg' as string | null,
};

function serve(rows: unknown[]) {
  query.mockImplementation((sql: string) =>
    Promise.resolve({ rows: sql.trimStart().startsWith('SELECT') ? rows : [] }),
  );
  connect.mockImplementation(async () => ({
    query: (sql: string, params?: unknown[]) => query(sql, params),
    release: vi.fn(),
  }));
}
const updateCall = () =>
  query.mock.calls.find(([sql]) => String(sql).trimStart().startsWith('UPDATE')) as
    | [string, unknown[]?]
    | undefined;
const updateParams = () => updateCall()?.[1];

describe('patient own profile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveIds.mockImplementation((id: string) => Promise.resolve([id, 'p1']));
    serve([record]);
  });

  it('returns the linked record with a signed photo and its first emergency contact', async () => {
    const profile = await patientOwnProfileService.getOwnProfile(USER);
    expect(profile).toMatchObject({
      id: 'p1',
      profile_image_url: 'https://s3/photo.jpg?signed',
      emergency_contact: { name: 'Ravi', relation: 'Brother', phone: '9000000001' },
    });
    expect(profile).not.toHaveProperty('user_account_id');
    expect(query.mock.calls[0]?.[1]).toEqual([[USER, 'p1'], USER]);
  });

  it('reads contacts saved by the mobile app and ignores malformed ones', async () => {
    serve([
      {
        ...record,
        emergency_contacts: [{ name: 'Ravi', relationship: 'Brother', phoneNumber: '900' }],
      },
    ]);
    expect((await patientOwnProfileService.getOwnProfile(USER))?.emergency_contact).toEqual({
      name: 'Ravi',
      relation: 'Brother',
      phone: '900',
    });
    serve([{ ...record, emergency_contacts: 9876543210 }]);
    expect((await patientOwnProfileService.getOwnProfile(USER))?.emergency_contact).toBeNull();
  });

  it('uses a single unlinked match, but shows nothing when several records match', async () => {
    const unlinked = { ...record, user_account_id: null };
    serve([unlinked]);
    expect((await patientOwnProfileService.getOwnProfile(USER))?.id).toBe('p1');
    serve([unlinked, { ...unlinked, id: 'p2' }]);
    expect(await patientOwnProfileService.getOwnProfile(USER)).toBeNull();
    await expect(
      patientOwnProfileService.updateOwnProfile(USER, { name: 'X' }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(updateParams()).toBeUndefined();
  });

  it('changes only the fields sent without overwriting untouched columns', async () => {
    await patientOwnProfileService.updateOwnProfile(USER, { occupation: null });
    const [sql, params] = updateCall() ?? [];
    expect(sql).toContain('occupation = $2');
    expect(sql).not.toContain('name =');
    expect(sql).not.toContain('address =');
    expect(sql).not.toContain('emergency_contacts =');
    expect(params).toEqual(['p1', null]);
  });

  it('keeps the combined address in step and the other emergency contacts', async () => {
    const contact = { name: 'Mala', relation: 'Mother', phone: '9000000003' };
    await patientOwnProfileService.updateOwnProfile(USER, {
      address_line_1: '9 New St',
      pincode: '600040',
      emergency_contact: contact,
    });
    const [sql, params = []] = updateCall() ?? [];
    expect(query.mock.calls.some(([s]) => String(s).includes('FOR UPDATE OF p'))).toBe(true);
    expect(sql).toContain('address_line_1 = $2');
    expect(sql).toContain('pincode = $3');
    expect(sql).toContain('address = $4');
    expect(sql).toContain('emergency_contacts = $5::jsonb');
    expect(sql).not.toContain('occupation =');
    expect(params[1]).toBe('9 New St');
    expect(params[2]).toBe('600040');
    expect(params[3]).toBe('9 New St, Chennai, 600040');
    expect(JSON.parse(params[4] as string)).toEqual([
      contact,
      { name: 'Second', relation: 'Aunt', phone: '9000000002' },
    ]);
  });

  it('serializes concurrent partial updates so neither occupation nor address edits are lost', async () => {
    const dbRow: Record<string, unknown> = { ...record };
    let lockChain = Promise.resolve();
    let releaseRowLock: (() => void) | null = null;
    let firstUpdateDelayed = false;

    const applyUpdate = (sql: string, params: unknown[]) => {
      const setMatch = sql.match(/SET\s+([\s\S]+?)\s+WHERE\s+id = \$1/i);
      if (!setMatch) return;
      for (const part of setMatch[1].split(',').map((s) => s.trim())) {
        const colMatch = part.match(/^([a-z0-9_]+)\s*=\s*\$(\d+)(?:::jsonb)?$/i);
        if (!colMatch) continue;
        const [, col, idx] = colMatch;
        const raw = params[Number(idx) - 1];
        dbRow[col] = col === 'emergency_contacts' && typeof raw === 'string' ? JSON.parse(raw) : raw;
      }
    };

    const runSql = async (sql: string, params: unknown[] = []) => {
      const trimmed = sql.trimStart();
      if (trimmed.startsWith('SELECT')) {
        if (trimmed.includes('FOR UPDATE OF p')) {
          const prev = lockChain;
          let unlock!: () => void;
          lockChain = new Promise<void>((resolve) => {
            unlock = resolve;
          });
          await prev;
          releaseRowLock = unlock;
        }
        return { rows: [{ ...dbRow }] };
      }
      if (trimmed.startsWith('UPDATE')) {
        if (!firstUpdateDelayed) {
          firstUpdateDelayed = true;
          await new Promise((r) => setTimeout(r, 15));
        }
        applyUpdate(trimmed, params);
        return { rows: [] };
      }
      if (trimmed === 'COMMIT' || trimmed === 'ROLLBACK') {
        releaseRowLock?.();
        releaseRowLock = null;
      }
      return { rows: [] };
    };

    query.mockImplementation((sql: string, params?: unknown[]) => runSql(sql, params));
    connect.mockImplementation(async () => ({
      query: (sql: string, params?: unknown[]) => runSql(sql, params),
      release: vi.fn(),
    }));

    await Promise.all([
      patientOwnProfileService.updateOwnProfile(USER, { occupation: 'Surgeon', city: 'Madurai' }),
      patientOwnProfileService.updateOwnProfile(USER, {
        address_line_1: '9 New St',
        pincode: '625001',
      }),
    ]);

    const final = await patientOwnProfileService.getOwnProfile(USER);
    expect(final?.occupation).toBe('Surgeon');
    expect(final?.city).toBe('Madurai');
    expect(final?.address_line_1).toBe('9 New St');
    expect(final?.pincode).toBe('625001');
    expect(final?.address).toBe('9 New St, Madurai, 625001');
  });

  it('resolves identity before checking out a pool client so concurrent saves do not stall on a full 1-connection pool', async () => {
    const trace: string[] = [];
    let poolInUse = false;
    const waiters: Array<() => void> = [];
    const acquireSlot = async () => {
      while (poolInUse) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      poolInUse = true;
    };
    const releaseSlot = () => {
      poolInUse = false;
      waiters.shift()?.();
    };

    resolveIds.mockImplementation(async (id: string) => {
      trace.push('resolveIds:start');
      await query('SELECT id FROM patients WHERE user_account_id = $1', [id]);
      trace.push('resolveIds:end');
      return [id, 'p1'];
    });

    query.mockImplementation(async (sql: string) => {
      await acquireSlot();
      try {
        return { rows: sql.trimStart().startsWith('SELECT') ? [record] : [] };
      } finally {
        releaseSlot();
      }
    });

    connect.mockImplementation(async () => {
      await acquireSlot();
      trace.push('connect');
      let released = false;
      return {
        query: async (sql: string) => ({
          rows: sql.trimStart().startsWith('SELECT') ? [record] : [],
        }),
        release: () => {
          if (!released) {
            released = true;
            trace.push('release');
            releaseSlot();
          }
        },
      };
    });

    // Single save proves identity resolution finishes before pool checkout.
    await patientOwnProfileService.updateOwnProfile(USER, { occupation: 'Nurse' });
    expect(trace).toEqual([
      'resolveIds:start',
      'resolveIds:end',
      'connect',
      'release',
      'resolveIds:start',
      'resolveIds:end',
    ]);

    // Concurrent saves under a 1-slot pool must both settle without deadlocking.
    await Promise.all([
      patientOwnProfileService.updateOwnProfile(USER, { occupation: 'Surgeon' }),
      patientOwnProfileService.updateOwnProfile(USER, { city: 'Coimbatore' }),
    ]);
    expect(poolInUse).toBe(false);

    // Ownership is still revalidated under lock if it changes between pre-resolution and lock.
    resolveIds.mockResolvedValueOnce([USER, 'p1']);
    connect.mockResolvedValueOnce({
      query: async () => ({ rows: [] }),
      release: vi.fn(),
    });
    await expect(
      patientOwnProfileService.updateOwnProfile(USER, { occupation: 'Physician' }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('refuses the patient’s own number as the emergency contact', async () => {
    await expect(
      patientOwnProfileService.updateOwnProfile(USER, {
        emergency_contact: { name: 'Me', relation: '', phone: '+91 98765 43210' },
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(updateParams()).toBeUndefined();
  });

  it('removes an uploaded photo that could not be saved', async () => {
    uploadImage.mockResolvedValue({ url: 'https://s3/new.jpg', key: 'k1' });
    const failUpdate = (sql: string) =>
      sql.trimStart().startsWith('UPDATE')
        ? Promise.reject(new Error('down'))
        : Promise.resolve({ rows: sql.trimStart().startsWith('SELECT') ? [record] : [] });
    query.mockImplementation(failUpdate);
    connect.mockImplementation(async () => ({
      query: (sql: string) => failUpdate(sql),
      release: vi.fn(),
    }));
    const file = { buffer: Buffer.from('x'), mimetype: 'image/png', originalname: 'a.png' };
    await expect(patientOwnProfileService.updatePhoto(USER, file)).rejects.toThrow('down');
    expect(deleteImage).toHaveBeenCalledWith('k1');
  });

  it('rejects phone, email, clinical and unknown fields, and bad values', () => {
    const ok = (body: unknown) => updateOwnProfileSchema.safeParse(body).success;
    for (const key of ['phone', 'email', 'blood_group', 'status', 'user_account_id', 'id']) {
      expect(ok({ [key]: 'x' })).toBe(false);
    }
    expect(ok({ name: ' ' })).toBe(false);
    expect(ok({ date_of_birth: '2999-01-01' })).toBe(false);
    expect(ok({ date_of_birth: '2001-02-30' })).toBe(false);
    expect(ok({ emergency_contact: { name: 'A', phone: '123' } })).toBe(false);
    expect(updateOwnProfileSchema.parse({ city: ' ', gender: null })).toEqual({
      city: null,
      gender: null,
    });
  });

  it('is only for patient logins', async () => {
    const req = { user: { id: USER, role: 'doctor' } } as Request;
    for (const action of ['getOwnProfile', 'updateOwnProfile', 'removeOwnPhoto'] as const) {
      await expect(patientPortalController[action](req, {} as Response)).rejects.toBeInstanceOf(
        ForbiddenError,
      );
    }
    expect(query).not.toHaveBeenCalled();
  });
});
