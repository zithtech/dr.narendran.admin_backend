import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env['R2_PUBLIC_URL'] = 'https://pub.example.com/';
});
const sendMail = vi.hoisted(() => vi.fn().mockResolvedValue({ messageId: 'm1' }));
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail }) } }));

import fs from 'node:fs';
import { Readable } from 'node:stream';

import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';

// The proxy needs a signed-in user; these tests are about what it serves, not about login.
vi.mock('@/http/middleware/authenticate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/http/middleware/authenticate.js')>();
  const signedIn = (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'u1', email: 'u@example.test', role: 'admin', tokenVersion: 1 } as never;
    next();
  };
  return { ...actual, requireAuth: signedIn, requireMediaAuth: signedIn };
});

import { buildApp } from '@/http/app.js';
import { LabReferralEmailService } from '@/modules/labs/labReferralEmail.service.js';
import { PrescriptionTemplatesService } from '@/modules/prescription_templates/prescription_templates.service.js';
import { isPrivateKey } from '@/modules/s3/fileAccess.js';
import { s3Service } from '@/modules/s3/s3.service.js';
import { signPhotoUrl, signStoredUrl, storageKeyCandidates, storageKeyFromUrl } from '@/modules/s3/signStoredUrl.js';

const S3 = 'https://bucket.s3.ap-south-1.amazonaws.com';
const EXPIRED = '?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=604800&X-Amz-Signature=abc';
const app = buildApp();

beforeEach(() => {
  vi.restoreAllMocks();
  sendMail.mockClear();
  (s3Service as any).s3.config.credentials = () =>
    Promise.resolve({ accessKeyId: 'AKIATEST', secretAccessKey: 'test-secret' });
});

describe('getReadUrl', () => {
  it('never signs for longer than 15 minutes and forbids caching', async () => {
    for (const ttl of [undefined, 604800]) {
      const url = new URL(await s3Service.getReadUrl('lab_reports/none/r.pdf', ttl));
      expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
      expect(url.searchParams.get('response-cache-control')).toBe('private, no-store');
    }
  });

  it('keeps a shorter time when one is asked for', async () => {
    const url = new URL(await s3Service.getReadUrl('lab_reports/none/r.pdf', 300));
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
  });
});

describe('isPrivateKey', () => {
  it.each([
    'lab_reports/p/r.pdf',
    '/uploads/lab_reports/p/r.pdf',
    'avatars/../prescriptions/p.pdf',
    'uploads//chat\\c1\\x.png',
    'LAB_REPORTS/r.pdf',
  ])('treats %s as medical', (key) => expect(isPrivateKey(key)).toBe(true));

  it.each(['patient-profiles/u/p.jpg', 'uploads/prescription_templates/h/logo.png', 'branding/logos/l.png'])(
    'treats %s as a photo or logo',
    (key) => expect(isPrivateKey(key)).toBe(false),
  );
});

describe('signStoredUrl', () => {
  beforeEach(() => {
    vi.spyOn(s3Service, 'getReadUrl').mockImplementation((key) => Promise.resolve(`signed:${key}`));
  });

  it('signs S3 URLs, expired links and bare keys again from their key', async () => {
    await expect(signStoredUrl(`${S3}/prescriptions/p%201.pdf`)).resolves.toBe('signed:prescriptions/p 1.pdf');
    await expect(signStoredUrl(`${S3}/prescriptions/p.pdf${EXPIRED}`)).resolves.toBe('signed:prescriptions/p.pdf');
    await expect(signStoredUrl('lab_reports/r.pdf')).resolves.toBe('signed:lab_reports/r.pdf');
    await expect(signStoredUrl('/api/proxy/image?key=lab_reports%2Fr.pdf')).resolves.toBe('signed:lab_reports/r.pdf');
  });

  it('leaves everything that is not our storage alone', async () => {
    const pdfRoute = '/appointments/1/prescriptions/2/pdf';
    await expect(signStoredUrl(pdfRoute)).resolves.toBe(pdfRoute);
    await expect(signStoredUrl('https://example.com/a.png')).resolves.toBe('https://example.com/a.png');
    expect(storageKeyFromUrl('https://evil.example/x.amazonaws.com/lab_reports/a.pdf')).toBeNull();
    await expect(signStoredUrl(null)).resolves.toBeNull();
  });

  it('does not sign a medical file set as a profile photo', async () => {
    await expect(signPhotoUrl(`${S3}/lab_reports/other/r.pdf`)).resolves.toBeNull();
    await expect(signPhotoUrl('/uploads/lab_reports/other/r.pdf')).resolves.toBeNull();
    await expect(signPhotoUrl(`${S3}/patient-profiles/u/p.jpg`)).resolves.toBe('signed:patient-profiles/u/p.jpg');
  });
});

describe('/uploads', () => {
  it('never serves medical files', async () => {
    const read = vi.spyOn(s3Service, 'getObjectStream');
    expect((await request(app).get('/uploads/lab_reports/r.pdf')).status).toBe(403);
    expect((await request(app).get('/uploads/avatars/..%2flab_reports/r.pdf')).status).toBe(403);
    expect(read).not.toHaveBeenCalled();
  });

  it('reads photos from S3, whichever way the key was saved', async () => {
    const read = vi.spyOn(s3Service, 'getObjectStream').mockImplementation((key) =>
      key === 'avatars/u.png'
        ? Promise.resolve({ stream: Readable.from([Buffer.from('photo')]), contentType: 'image/png' })
        : Promise.reject(new Error('NoSuchKey')),
    );
    const res = await request(app).get('/uploads/avatars/u.png');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(Buffer.from('photo'));
    expect(read).toHaveBeenCalled();
    expect((await request(app).get('/uploads/avatars/missing.png')).status).toBe(404);
  });
});

describe('storage', () => {
  it('finds the key in every kind of saved reference', () => {
    const both = ['avatars/u.png', 'uploads/avatars/u.png'];
    for (const ref of ['avatars/u.png', '/uploads/avatars/u.png', 'http://localhost:4000/uploads/avatars/u.png']) {
      expect([...storageKeyCandidates(ref)].sort()).toEqual(both);
    }
    expect(storageKeyCandidates(`${S3}/avatars/u.png${EXPIRED}`)).toEqual(['avatars/u.png']);
    const once = `/api/proxy/image?url=${encodeURIComponent(`${S3}/avatars/u.png`)}`;
    const twice = `https://api.example.com/api/proxy/image?url=${encodeURIComponent(once)}`;
    expect(storageKeyCandidates(twice)).toEqual(['avatars/u.png']);
    expect(storageKeyCandidates('https://example.com/a.png')).toEqual([]);
    for (const key of storageKeyCandidates('../../.env')) expect(key).not.toContain('..');
  });

  it('fails the upload when S3 does, and writes nothing to disk', async () => {
    vi.spyOn((s3Service as any).s3, 'send').mockRejectedValue(new Error('S3 down'));
    const write = vi.spyOn(fs.promises, 'writeFile');
    const writeSync = vi.spyOn(fs, 'writeFileSync');
    await expect(s3Service.uploadBuffer('avatars/u.png', Buffer.from('x'))).rejects.toMatchObject({ statusCode: 503 });
    expect(write).not.toHaveBeenCalled();
    expect(writeSync).not.toHaveBeenCalled();
  });
});

describe('lab referral email', () => {
  const payload = {
    lab: { id: 'l1', name: 'Lab', email: 'lab@example.com' },
    hospital: { name: 'Hospital' },
    doctor: { name: 'Doctor' },
    patient: { name: 'Test Patient' },
    prescription: {
      prescriptionId: 'p1',
      prescriptionDate: '2026-01-01',
      prescriptionUrl: `${S3}/prescriptions/d/photo.jpg${EXPIRED}`,
    },
    recommendedTests: [{ testName: 'CBC' }],
  };

  it('attaches an uploaded prescription from storage and contains no link', async () => {
    vi.spyOn(s3Service, 'getObjectStream').mockResolvedValue({
      stream: Readable.from([Buffer.from('photo')]),
      contentType: 'image/jpeg',
    });
    await expect(LabReferralEmailService.sendReferralEmail(payload)).resolves.toBe(true);
    const mail = sendMail.mock.calls[0]![0];
    expect(s3Service.getObjectStream).toHaveBeenCalledWith('prescriptions/d/photo.jpg');
    expect(mail.html).not.toMatch(/href=|amazonaws|X-Amz/);
    expect(mail.html).toContain('attached to this email');
    expect(mail.attachments).toEqual([
      { filename: 'Prescription_Test_Patient.jpg', content: Buffer.from('photo'), contentType: 'image/jpeg' },
    ]);
  });

  it('still sends when the file cannot be loaded, without claiming an attachment', async () => {
    vi.spyOn(s3Service, 'getObjectStream').mockRejectedValue(new Error('gone'));
    await expect(LabReferralEmailService.sendReferralEmail(payload)).resolves.toBe(true);
    const mail = sendMail.mock.calls[0]![0];
    expect(mail.attachments).toBeUndefined();
    expect(mail.html).not.toMatch(/attached to this email|href=/);
  });
});

describe('image proxy', () => {
  const get = (url: string) => request(app).get('/api/proxy/image').query({ url: url });

  beforeEach(() => {
    vi.spyOn(s3Service, 'getObjectStream').mockImplementation(() =>
      Promise.resolve({ stream: Readable.from([Buffer.from('file')]), contentType: 'image/png' }),
    );
  });

  it('refuses a medical file without a live link', async () => {
    const res = await get(`${S3}/lab_reports/p/r.pdf`);
    expect(res.status).toBe(403);
    expect(s3Service.getObjectStream).not.toHaveBeenCalled();
  });

  it('lets S3 check a signed link to a medical file', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(new Response('file', { headers: { 'content-type': 'image/png' } })),
    );
    // Only a link to our own bucket is fetched (see proxySsrf.test.ts for other hosts).
    const ownBucket = `https://${(s3Service as any).bucketName}.s3.amazonaws.com`;
    const url = `${ownBucket}/prescriptions/d/p.png${EXPIRED}`;
    const res = await get(url);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(fetchMock.mock.calls[0]![0]).toBe(url);
    expect(s3Service.getObjectStream).not.toHaveBeenCalled();
  });

  it('serves photos, cached only in the viewer\'s browser', async () => {
    const res = await get(`${S3}/patient-profiles/u/p.png`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, max-age=3600');
  });

  it('never reads a file from the server', async () => {
    const read = vi.mocked(s3Service.getObjectStream).mockRejectedValue(new Error('NoSuchKey'));
    // Traversal is refused before any lookup; anything else is only looked up in S3.
    for (const ref of ['../package.json', '/uploads/../package.json']) {
      expect((await get(ref)).status).toBe(400);
    }
    expect(read).not.toHaveBeenCalled();
    for (const ref of ['package.json', '/etc/hosts']) {
      expect((await get(ref)).status).toBe(404);
    }
    expect(read).toHaveBeenCalled();
  });

  it('never hands out the permanent R2 public URL', async () => {
    (s3Service as any).isR2 = true;
    vi.spyOn((s3Service as any).s3, 'send').mockResolvedValue({});
    try {
      expect(await s3Service.getReadUrl('lab_reports/none/r.pdf')).toContain('X-Amz-Signature=');
      const { fileUrl } = await s3Service.uploadBuffer('lab_reports/none/r.pdf', Buffer.from('x'));
      expect(fileUrl).toContain('.r2.cloudflarestorage.com/lab_reports/none/r.pdf');
      expect(storageKeyFromUrl('https://pub.example.com/lab_reports/a.pdf')).toBe('lab_reports/a.pdf');
      expect(storageKeyFromUrl('https://pub.example.com/uploads/l.png')).toBe('uploads/l.png');
    } finally {
      (s3Service as any).isR2 = false;
    }
  });

  it('does not load server files as template images', async () => {
    vi.mocked(s3Service.getObjectStream).mockRejectedValue(new Error('NoSuchKey'));
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    for (const ref of ['package.json', '../package.json', '/etc/hosts']) {
      expect(await PrescriptionTemplatesService.resolveImageBuffer(ref)).toBeFalsy();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
