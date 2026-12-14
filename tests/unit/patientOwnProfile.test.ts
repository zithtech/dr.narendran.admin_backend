import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { query, uploadImage, deleteImage } = vi.hoisted(() => ({
  query: vi.fn(),
  uploadImage: vi.fn(),
  deleteImage: vi.fn(),
}));

vi.mock('@/db/pool.js', () => ({ pool: { query, connect: vi.fn() } }));
vi.mock('@/modules/patients/patients.service.js', () => ({
  signProfileUrl: (url: string) => Promise.resolve(`${url}?signed`),
}));
vi.mock('@/modules/patients/patientProfileImage.service.js', () => ({
  uploadPatientProfileImage: uploadImage,
  deletePatientProfileImage: deleteImage,
}));
vi.mock('@/modules/patient_portal/patient_portal.service.js', () => ({
  patientPortalService: {
    resolveAllPatientIdentityIds: (id: string) => Promise.resolve([id, 'p1']),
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
}
const updateParams = () =>
  query.mock.calls.find(([sql]) => String(sql).startsWith('UPDATE'))?.[1] as unknown[] | undefined;

describe('patient own profile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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

  it('changes only the fields sent', async () => {
    await patientOwnProfileService.updateOwnProfile(USER, { occupation: null });
    expect(updateParams()).toEqual([
      'p1',
      'Asha',
      '1990-05-15',
      'FEMALE',
      null,
      null,
      '1 Old St, Chennai',
      '1 Old St',
      null,
      'Chennai',
      null,
      null,
      JSON.stringify(record.emergency_contacts),
    ]);
  });

  it('keeps the combined address in step and the other emergency contacts', async () => {
    const contact = { name: 'Mala', relation: 'Mother', phone: '9000000003' };
    await patientOwnProfileService.updateOwnProfile(USER, {
      address_line_1: '9 New St',
      pincode: '600040',
      emergency_contact: contact,
    });
    const params = updateParams() ?? [];
    expect(params[6]).toBe('9 New St, Chennai, 600040');
    expect(JSON.parse(params[12] as string)).toEqual([
      contact,
      { name: 'Second', relation: 'Aunt', phone: '9000000002' },
    ]);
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
    query.mockImplementation((sql: string) =>
      sql.trimStart().startsWith('SELECT')
        ? Promise.resolve({ rows: [record] })
        : Promise.reject(new Error('down')),
    );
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
