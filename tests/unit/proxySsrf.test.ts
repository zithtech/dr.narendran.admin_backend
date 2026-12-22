import { Readable } from 'node:stream';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { proxyImage } from '@/modules/proxy/proxy.controller.js';
import { s3Service } from '@/modules/s3/s3.service.js';

/**
 * The image proxy must never make the server fetch a caller-chosen host (SSRF).
 * Calls the controller directly: route authentication is covered elsewhere.
 */

const BUCKET = 'test-bucket';
const REGION = 'ap-south-2';
const OWN = `https://${BUCKET}.s3.${REGION}.amazonaws.com`;
const SIG = '?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=900&X-Amz-Signature=abc';

function fakeRes() {
  const out = { status: 200, headers: {} as Record<string, string>, body: undefined as unknown };
  const res = {
    statusCode: 200,
    status(code: number) {
      out.status = code;
      this.statusCode = code;
      return this;
    },
    setHeader(k: string, v: string) {
      out.headers[k.toLowerCase()] = v;
      return this;
    },
    send(body: unknown) {
      out.body = body;
      return this;
    },
    on() {
      return this;
    },
    once() {
      return this;
    },
    emit() {
      return true;
    },
    write() {
      return true;
    },
    end() {
      return this;
    },
  };
  return { res: res as unknown as Response, out };
}

async function call(url: string) {
  const { res, out } = fakeRes();
  await proxyImage({ query: { url }, params: {} } as unknown as Request, res);
  return out;
}

describe('image proxy SSRF protection', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let streamSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    (s3Service as unknown as { isR2: boolean }).isR2 = false;
    (s3Service as unknown as { bucketName: string }).bucketName = BUCKET;
    fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('PNG', { headers: { 'content-type': 'image/png' } }));
    streamSpy = vi.spyOn(s3Service, 'getObjectStream').mockImplementation(() =>
      Promise.resolve({ stream: Readable.from([Buffer.from('PNG')]), contentType: 'image/png' }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1:5000/api/users',
    'http://localhost/admin',
    'http://[::1]/',
    'https://evil.attacker.com/exfil.png',
    'https://drive.google.com/file/d/12345',
    'file:///etc/passwd',
    'gopher://127.0.0.1:6379/_INFO',
    'ftp://example.com/x.png',
  ])('refuses %s with 400 and fetches nothing', async (url) => {
    const out = await call(url);
    expect(out.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(streamSpy).not.toHaveBeenCalled();
  });

  it.each([
    // A signature parameter alone used to be enough to get any URL fetched.
    `http://169.254.169.254/lab_reports/a.pdf${SIG}`,
    `https://other-bucket.s3.${REGION}.amazonaws.com/lab_reports/a.pdf${SIG}`,
    `https://${BUCKET}.s3.${REGION}.amazonaws.com.evil.com/lab_reports/a.pdf${SIG}`,
    `https://${BUCKET}.s3.${REGION}.amazonaws.com@evil.com/lab_reports/a.pdf${SIG}`,
    `https://${BUCKET}.s3.${REGION}.amazonaws.com:8443/lab_reports/a.pdf${SIG}`,
    `http://${BUCKET}.s3.${REGION}.amazonaws.com/lab_reports/a.pdf${SIG}`,
    `https://s3.${REGION}.amazonaws.com/other-bucket/lab_reports/a.pdf${SIG}`,
  ])('never fetches a signed link that is not our own bucket: %s', async (url) => {
    const out = await call(url);
    expect([400, 403]).toContain(out.status);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses an unsigned link to a medical file', async () => {
    const out = await call(`${OWN}/lab_reports/p/r.pdf`);
    expect(out.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(streamSpy).not.toHaveBeenCalled();
  });

  it('lets S3 check a signed link to our own bucket, refusing redirects', async () => {
    const url = `${OWN}/lab_reports/p/r.png${SIG}`;
    const out = await call(url);
    expect(out.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]![0]).toBe(url);
    expect((fetchSpy.mock.calls[0]![1] as RequestInit).redirect).toBe('error');
    expect(out.headers['cache-control']).toBe('private, no-store');
  });

  it('reads logos and photos from our bucket with the SDK, never by URL', async () => {
    const out = await call(
      `https://s3.${REGION}.amazonaws.com/${BUCKET}/branding/logos/logo-1-Clinic_Logo.png`,
    );
    expect(out.status).toBe(200);
    expect(streamSpy).toHaveBeenCalledWith('branding/logos/logo-1-Clinic_Logo.png');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('serves a bare storage key', async () => {
    const out = await call('branding/logos/logo.png');
    expect(out.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('s3Service.isOwnBucketUrl', () => {
  beforeEach(() => {
    (s3Service as unknown as { isR2: boolean }).isR2 = false;
    (s3Service as unknown as { bucketName: string }).bucketName = BUCKET;
  });

  it.each([
    [`${OWN}/a.png`, true],
    [`https://s3.${REGION}.amazonaws.com/${BUCKET}/a.png`, true],
    [`https://${BUCKET}.s3.amazonaws.com/a.png`, true],
    [`${OWN}/`, false],
    [`https://s3.${REGION}.amazonaws.com/${BUCKET}/`, false],
    [`https://s3.${REGION}.amazonaws.com/${BUCKET}-evil/a.png`, false],
    [`https://evil-${BUCKET}.s3.${REGION}.amazonaws.com/a.png`, false],
    [`https://${BUCKET}.s3.us-east-1.amazonaws.com/a.png`, false],
    ['https://169.254.169.254/a.png', false],
    ['not a url', false],
  ])('%s -> %s', (url, expected) => {
    expect(s3Service.isOwnBucketUrl(url)).toBe(expected);
  });
});
