import request from 'supertest';
import {beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('@/modules/master/master.service.js', () => ({
  seedDefaultMasterAdmins: vi.fn(),
  masterService: {generatePasswordResetToken: vi.fn()},
}));

import {buildApp} from '@/http/app.js';
import {masterService} from '@/modules/master/master.service.js';

const app = buildApp();

beforeEach(() => {
  vi.resetAllMocks();
});

describe('POST /api/master/forgot-password', () => {
  it('never forwards a caller-supplied reset destination', async () => {
    vi.mocked(masterService.generatePasswordResetToken).mockResolvedValue(undefined as never);

    const res = await request(app)
      .post('/api/master/forgot-password')
      .send({email: 'admin@example.com', portalBaseUrl: 'https://attacker.example'});

    expect(res.status).toBe(200);
    expect(masterService.generatePasswordResetToken).toHaveBeenCalledTimes(1);
    const [, urlContext] = vi.mocked(masterService.generatePasswordResetToken).mock.calls[0]!;
    expect(urlContext).not.toHaveProperty('portalBaseUrl');
    expect(JSON.stringify(urlContext)).not.toContain('attacker.example');
  });
});
