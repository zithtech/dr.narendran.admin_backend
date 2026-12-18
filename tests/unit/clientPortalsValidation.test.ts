import { beforeEach, describe, expect, it, vi } from 'vitest';

const { poolQuery, poolConnect, createPortalAccount, resetPortalPassword } = vi.hoisted(() => ({
  poolQuery: vi.fn(),
  poolConnect: vi.fn(),
  createPortalAccount: vi.fn(),
  resetPortalPassword: vi.fn(),
}));

vi.mock('@/db/pool.js', () => ({ pool: { query: poolQuery, connect: poolConnect } }));
vi.mock('@/modules/lab_portal/lab_portal.service.js', () => ({
  labPortalService: { createPortalAccount, resetPortalPassword, resendPortalInvite: vi.fn() },
}));
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail: vi.fn(() => Promise.resolve({})) }) },
}));

import { ConflictError, NotFoundError, ValidationError } from '@/http/errors.js';
import { clientPortalsService } from '@/modules/client_portals/client_portals.service.js';

const LAB_ID = '11111111-1111-4111-8111-111111111111';
const PORTAL_ID = '22222222-2222-4222-8222-222222222222';

function uniqueViolation(constraint: string) {
  return Object.assign(new Error(`duplicate key value violates unique constraint "${constraint}"`), {
    code: '23505',
    constraint,
  });
}

let mockClient: { query: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> };

beforeEach(() => {
  vi.clearAllMocks();
  poolQuery.mockResolvedValue({ rows: [] });
  mockClient = { query: vi.fn(), release: vi.fn() };
  poolConnect.mockResolvedValue(mockClient);
});

describe('clientPortalsService.create', () => {
  const input = {
    lab_id: LAB_ID,
    username: 'city_lab',
    email: 'Lab@Example.com',
    password: 'secret123',
    status: 'ACTIVE' as const,
  };

  it('requires a linked lab', async () => {
    await expect(clientPortalsService.create({ ...input, lab_id: undefined })).rejects.toThrow(ValidationError);
    expect(createPortalAccount).not.toHaveBeenCalled();
  });

  it('requires a password', async () => {
    await expect(clientPortalsService.create({ ...input, password: undefined })).rejects.toThrow(ValidationError);
  });

  it('creates the portal through the Linked Labs portal service', async () => {
    createPortalAccount.mockResolvedValue({
      account: { id: PORTAL_ID, lab_id: LAB_ID, username: 'city_lab', email: 'lab@example.com' },
      login_url: 'https://app.example.com/client/login',
    });

    const result = await clientPortalsService.create(input);

    expect(createPortalAccount).toHaveBeenCalledWith(
      LAB_ID,
      expect.objectContaining({ username: 'city_lab', email: 'lab@example.com', password: 'secret123' }),
      undefined,
    );
    expect(result).toMatchObject({ id: PORTAL_ID, role: 'Lab Admin' });
  });

  it('passes sendEmail flag through to the Linked Labs portal service', async () => {
    createPortalAccount.mockResolvedValue({
      account: { id: PORTAL_ID, lab_id: LAB_ID, username: 'city_lab', email: 'lab@example.com' },
      login_url: 'https://app.example.com/client/login',
    });

    await clientPortalsService.create({ ...input, sendEmail: false });

    expect(createPortalAccount).toHaveBeenCalledWith(
      LAB_ID,
      expect.objectContaining({ sendEmail: false }),
      undefined,
    );
  });

  it('passes through the conflict for a lab that already has a portal', async () => {
    createPortalAccount.mockRejectedValue(new ConflictError('A Client Portal account already exists for this lab.'));
    await expect(clientPortalsService.create(input)).rejects.toThrow(ConflictError);
  });

  it('turns a racing duplicate lab insert into a 409', async () => {
    createPortalAccount.mockRejectedValue(uniqueViolation('lab_portal_users_lab_id_key'));
    await expect(clientPortalsService.create(input)).rejects.toThrow(
      'A Client Portal already exists for this lab.',
    );
  });

  it('turns a racing duplicate username insert into a 409', async () => {
    createPortalAccount.mockRejectedValue(uniqueViolation('lab_portal_users_username_key'));
    await expect(clientPortalsService.create(input)).rejects.toThrow(ConflictError);
  });
});

describe('clientPortalsService.update', () => {
  const input = { username: 'city_lab', email: 'lab@example.com', status: 'ACTIVE' as const };

  it('rejects a username used by another portal', async () => {
    mockClient.query.mockResolvedValueOnce({ rows: [{ id: 'other' }] });

    await expect(clientPortalsService.update(PORTAL_ID, input)).rejects.toThrow(ConflictError);
    expect(mockClient.query).toHaveBeenCalledWith(
      expect.stringContaining('LOWER(username) = $1 AND id <> $2'),
      ['city_lab', PORTAL_ID],
    );
    expect(mockClient.release).toHaveBeenCalled();
  });

  it('rejects a short new password', async () => {
    await expect(clientPortalsService.update(PORTAL_ID, { ...input, password: '123' })).rejects.toThrow(
      ValidationError,
    );
    expect(mockClient.release).toHaveBeenCalled();
  });

  it('updates the lab portal account and returns the lab name', async () => {
    mockClient.query
      .mockResolvedValueOnce({ rows: [] }) // username free
      .mockResolvedValueOnce({ rows: [{ id: PORTAL_ID, lab_id: LAB_ID, username: 'city_lab' }] })
      .mockResolvedValueOnce({ rows: [{ name: 'City Lab' }] });

    const result = await clientPortalsService.update(PORTAL_ID, input);

    expect(result).toMatchObject({ id: PORTAL_ID, lab_name: 'City Lab', role: 'Lab Admin' });
  });

  it('turns a racing duplicate username update into a 409', async () => {
    mockClient.query
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(uniqueViolation('lab_portal_users_username_key'));

    await expect(clientPortalsService.update(PORTAL_ID, input)).rejects.toThrow(ConflictError);
  });

  it('throws NotFoundError when neither a lab nor a legacy portal matches', async () => {
    mockClient.query
      .mockResolvedValueOnce({ rows: [] }) // username free
      .mockResolvedValueOnce({ rows: [] }) // lab_portal_users update
      .mockResolvedValueOnce({ rows: [] }); // legacy update

    await expect(clientPortalsService.update(PORTAL_ID, input)).rejects.toThrow(NotFoundError);
  });
});

describe('clientPortalsService.delete', () => {
  it('deletes a lab portal account', async () => {
    mockClient.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: PORTAL_ID }] });

    await expect(clientPortalsService.delete(PORTAL_ID)).resolves.toBe(true);
    expect(mockClient.query).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM lab_portal_users'), [
      PORTAL_ID,
    ]);
  });

  it('throws NotFoundError for an unknown id and rolls back', async () => {
    mockClient.query
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // DELETE lab_portal_users
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // DELETE client_portals
      .mockResolvedValueOnce({ rows: [] }); // ROLLBACK

    await expect(clientPortalsService.delete(PORTAL_ID)).rejects.toThrow(NotFoundError);
    expect(mockClient.query).toHaveBeenCalledWith('ROLLBACK');
  });
});

describe('clientPortalsService.resetPassword', () => {
  it('validates minimum password length', async () => {
    await expect(
      clientPortalsService.resetPassword(PORTAL_ID, { newPassword: '123' }),
    ).rejects.toThrow(ValidationError);
  });

  it('delegates to labPortalService.resetPortalPassword for lab-linked portals', async () => {
    poolQuery.mockResolvedValueOnce({ rows: [{ id: PORTAL_ID, lab_id: LAB_ID }] });
    resetPortalPassword.mockResolvedValueOnce({ success: true, message: 'Password reset successfully.' });

    const result = await clientPortalsService.resetPassword(PORTAL_ID, {
      newPassword: 'NewPassword1!',
      sendEmail: true,
    });

    expect(resetPortalPassword).toHaveBeenCalledWith(
      LAB_ID,
      expect.objectContaining({ newPassword: 'NewPassword1!', sendEmail: true }),
      undefined,
    );
    expect(result).toEqual({ success: true, message: 'Password reset successfully.' });
  });
});
