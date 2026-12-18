import { Readable } from 'node:stream';

import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/modules/users/users.repository.js');

import { env } from '@/config/env.js';
import { buildApp } from '@/http/app.js';
import { signMediaToken, verifyAccessToken, verifyMediaToken } from '@/modules/auth/tokens.js';
import { s3Service } from '@/modules/s3/s3.service.js';
import * as usersRepository from '@/modules/users/users.repository.js';

import { ALICE_ID, bearer, makeAuthContext, tokenFor } from '../helpers/fixtures.js';

const app = buildApp();
const image = (token?: string) =>
  request(app)
    .get('/api/proxy/image')
    .query({ key: 'branding/logos/logo.png', ...(token ? { token } : {}) });
const mediaTokenFor = async (sessionToken: string) =>
  (await request(app).post('/api/auth/media-token').set(...bearer(sessionToken))).body as {
    token: string;
    expiresIn: number;
  };

beforeEach(() => {
  vi.restoreAllMocks();
  vi.mocked(usersRepository.findAuthContextById).mockResolvedValue(makeAuthContext());
  vi.spyOn(s3Service, 'getObjectStream').mockImplementation(() =>
    Promise.resolve({ stream: Readable.from([Buffer.from('png')]), contentType: 'image/png' }),
  );
});

describe('media tokens', () => {
  it('are issued to a signed-in session, short-lived and never cached', async () => {
    const res = await request(app).post('/api/auth/media-token').set(...bearer(tokenFor()));
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.expiresIn).toBe(3600);
    expect(verifyMediaToken(res.body.token)).toMatchObject({ kind: 'user', sub: ALICE_ID });

    expect((await request(app).post('/api/auth/media-token')).status).toBe(401);
  });

  it('load an image through the proxy URL', async () => {
    const { token } = await mediaTokenFor(tokenFor());
    const res = await image(token);
    expect(res.status).toBe(200);
  });

  it('are the only token a media URL accepts: a session token there is refused', async () => {
    expect((await image(tokenFor())).status).toBe(401);
    expect((await image()).status).toBe(401);
    // The header still works as on every other route.
    expect((await image().set(...bearer(tokenFor()))).status).toBe(200);
  });

  it('never work as a session token, on any route or the socket', async () => {
    const { token } = await mediaTokenFor(tokenFor());
    expect((await request(app).get('/api/auth/me').set(...bearer(token))).status).toBe(401);
    expect(() => verifyAccessToken(token)).toThrow();
    // Nor can one be traded for another media token.
    expect((await request(app).post('/api/auth/media-token').set(...bearer(token))).status).toBe(401);
  });

  it('stop working when the session is revoked, and when they expire', async () => {
    const { token } = await mediaTokenFor(tokenFor());
    vi.mocked(usersRepository.findAuthContextById).mockResolvedValue(makeAuthContext({ tokenVersion: 1 }));
    expect((await image(token)).status).toBe(401);

    vi.mocked(usersRepository.findAuthContextById).mockResolvedValue(makeAuthContext());
    const expired = jwt.sign(
      { kind: 'user', email: 'alice@example.com', role: 'patient', tv: 0, exp: Math.floor(Date.now() / 1000) - 10 },
      env.JWT_SECRET,
      { subject: ALICE_ID, issuer: 'drnarendran-api', audience: 'drnarendran-media', algorithm: 'HS256' },
    );
    expect((await image(expired)).status).toBe(401);
  });

  it('work for a partner portal session, against the partner account only', async () => {
    vi.mocked(usersRepository.findClientPortalAuthContextById).mockResolvedValue({
      id: 'cp-1',
      email: 'partner@example.com',
      role: 'client-portal',
    } as never);
    const token = signMediaToken({ kind: 'client-portal', sub: 'cp-1' });

    expect((await image(token)).status).toBe(200);
    expect(usersRepository.findClientPortalAuthContextById).toHaveBeenCalledWith('cp-1');
    expect(usersRepository.findAuthContextById).not.toHaveBeenCalled();
  });
});
