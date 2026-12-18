import { beforeEach, describe, expect, it, vi } from 'vitest';

const mail = vi.hoisted(() => ({ sendMail: vi.fn() }));

vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail: mail.sendMail }) },
}));
vi.mock('argon2', () => ({ hash: vi.fn(() => Promise.resolve('hashed')) }));

vi.mock('@/db/pool.js', () => {
  const query = vi.fn((sql: string) => {
    if (sql.includes('FROM labs WHERE id')) return Promise.resolve({ rows: [{ id: 'lab-1', name: 'City Lab' }] });
    if (sql.includes('FROM lab_portal_users WHERE lab_id')) {
      return Promise.resolve({ rows: [{ id: 'portal-1', username: 'citylab', email: 'lab@city.test' }] });
    }
    return Promise.resolve({ rows: [] });
  });
  return { pool: { query, connect: () => Promise.resolve({ query, release: vi.fn() }) } };
});

import { labPortalService } from '@/modules/lab_portal/lab_portal.service.js';

describe('portal emails report what actually happened', () => {
  beforeEach(() => {
    mail.sendMail.mockReset();
    vi.stubEnv('SYSTEM_EMAIL', 'noreply@hms.test');
    vi.stubEnv('SYSTEM_APP_PASSWORD', 'test-password');
  });

  it('says the invitation was sent only when the mail server accepted it', async () => {
    mail.sendMail.mockResolvedValue({ messageId: 'm-1' });
    await expect(labPortalService.resendPortalInvite('lab-1')).resolves.toMatchObject({
      success: true,
      email_delivery: 'sent',
    });
  });

  it('reports a refused email instead of hiding it', async () => {
    mail.sendMail.mockRejectedValue(new Error('535 Authentication failed'));
    await expect(labPortalService.resendPortalInvite('lab-1')).resolves.toMatchObject({
      success: false,
      email_delivery: 'failed',
    });
    // A password reset still succeeds, but says its email did not go out.
    await expect(
      labPortalService.resetPortalPassword('lab-1', { newPassword: 'secret123' }),
    ).resolves.toMatchObject({ success: true, email_delivery: 'failed' });
  });

  it('says when no mail server is set up, and when no email was asked for', async () => {
    vi.stubEnv('SYSTEM_APP_PASSWORD', '');
    await expect(labPortalService.resendPortalInvite('lab-1')).resolves.toMatchObject({
      email_delivery: 'not_configured',
    });
    await expect(
      labPortalService.resetPortalPassword('lab-1', { newPassword: 'secret123', sendEmail: false }),
    ).resolves.toMatchObject({ email_delivery: 'not_requested' });
    expect(mail.sendMail).not.toHaveBeenCalled();
  });
});
