import { Readable } from 'node:stream';

import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/modules/users/users.repository.js');

import { env } from '@/config/env.js';
import { buildApp } from '@/http/app.js';
import { passwordVersionOf } from '@/modules/auth/passwordVersion.js';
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
    expect(res.body.expiresIn).toBe(900);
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

  it('stop working when the account is deleted or switched off', async () => {
    const { token } = await mediaTokenFor(tokenFor());
    vi.mocked(usersRepository.findAuthContextById).mockResolvedValue(null);
    expect((await image(token)).status).toBe(401);
  });
});

describe('media tokens open images only', () => {
  const get = (query: Record<string, string>, token: string) =>
    request(app).get('/api/proxy/image').query({ ...query, token });

  it.each(['branding/logos/a.png', 'avatars/a.png', 'patient-profiles/u1/a.png', 'uploads/doctor-profiles/a.png'])(
    'serves %s',
    async (key) => {
      const { token } = await mediaTokenFor(tokenFor());
      expect((await get({ key }, token)).status).toBe(200);
    },
  );

  it('refuses a medical file, even through a live signed link', async () => {
    const { token } = await mediaTokenFor(tokenFor());
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const signed = `https://${s3Service.getBucketName()}.s3.amazonaws.com/lab_reports/p1/a.png?X-Amz-Signature=abc`;
    for (const query of [{ key: 'lab_reports/p1/a.png' }, { key: 'uploads/chats/c1/a.png' }, { url: signed }]) {
      expect((await get(query, token)).status).toBe(403);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(s3Service.getObjectStream).not.toHaveBeenCalled();
  });

  it('refuses a file that is not an image, or is outside the image folders', async () => {
    const { token } = await mediaTokenFor(tokenFor());
    vi.mocked(s3Service.getObjectStream).mockImplementation((key) =>
      key === 'exports/a.png'
        ? Promise.resolve({ stream: Readable.from(['x']), contentType: 'image/png' })
        : key === 'uploads/docs/a.pdf'
          ? Promise.resolve({ stream: Readable.from(['x']), contentType: 'application/pdf' })
          : Promise.reject(new Error('NoSuchKey')),
    );
    expect((await get({ key: 'uploads/docs/a.pdf' }, token)).status).toBe(403);
    expect((await get({ key: 'exports/a.png' }, token)).status).toBe(403);
    // The Authorization header is not limited this way.
    const byHeader = await request(app)
      .get('/api/proxy/image')
      .query({ key: 'uploads/docs/a.pdf' })
      .set(...bearer(tokenFor()));
    expect(byHeader.status).toBe(200);
  });
});

describe('partner portal sessions', () => {
  const account = (passwordHash: string) => ({
    id: 'cp-1',
    email: 'partner@example.com',
    role: 'client_portal' as const,
    tokenVersion: 0,
    passwordVersion: passwordVersionOf(passwordHash),
  });
  const session = (claims: object = { pv: passwordVersionOf('hash-1') }) =>
    jwt.sign({ id: 'cp-1', role: 'Lab Staff', isClientPortal: true, ...claims }, env.JWT_SECRET, {
      algorithm: 'HS256',
      expiresIn: '1h',
    });
  const issue = (token: string) => request(app).post('/api/auth/media-token').set(...bearer(token));

  beforeEach(() => {
    vi.mocked(usersRepository.findClientPortalAuthContextById).mockResolvedValue(account('hash-1'));
  });

  it('get a media token, checked against the partner account only', async () => {
    const issued = await issue(session());
    expect(issued.status).toBe(200);
    vi.mocked(usersRepository.findAuthContextById).mockClear();

    expect((await image((issued.body as { token: string }).token)).status).toBe(200);
    expect(usersRepository.findClientPortalAuthContextById).toHaveBeenLastCalledWith('cp-1');
    expect(usersRepository.findAuthContextById).not.toHaveBeenCalled();
  });

  it('end, with their media tokens, when the account is switched off or deleted', async () => {
    const token = signMediaToken({ kind: 'client-portal', sub: 'cp-1', passwordVersion: passwordVersionOf('hash-1') });
    expect((await image(token)).status).toBe(200);
    vi.mocked(usersRepository.findClientPortalAuthContextById).mockResolvedValue(null);
    expect((await image(token)).status).toBe(401);
    expect((await issue(session())).status).toBe(401);
  });

  it('end, with their media tokens, when the password is changed', async () => {
    const token = signMediaToken({ kind: 'client-portal', sub: 'cp-1', passwordVersion: passwordVersionOf('hash-1') });
    vi.mocked(usersRepository.findClientPortalAuthContextById).mockResolvedValue(account('hash-2'));
    expect((await image(token)).status).toBe(401);
    expect((await issue(session())).status).toBe(401);
    expect((await issue(session({ pv: passwordVersionOf('hash-2') }))).status).toBe(200);
  });

  it('are refused when the token does not say which password it was issued for', async () => {
    expect((await issue(session({}))).status).toBe(401);
  });
});
