import { Readable, Writable } from 'node:stream';
import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockVerifyAccessToken,
  mockFindAuthContextById,
  mockHasPermission,
  mockPoolQuery,
  mockCanAccessPrescription,
} = vi.hoisted(() => ({
  mockVerifyAccessToken: vi.fn(),
  mockFindAuthContextById: vi.fn(),
  mockHasPermission: vi.fn(),
  mockPoolQuery: vi.fn(),
  mockCanAccessPrescription: vi.fn(),
}));

vi.mock('@/modules/auth/tokens.js', () => ({
  verifyAccessToken: mockVerifyAccessToken,
}));

vi.mock('@/modules/users/users.repository.js', () => ({
  findAuthContextById: mockFindAuthContextById,
}));

vi.mock('@/modules/rbac/rbac.service.js', () => ({
  rbacService: {
    hasPermission: mockHasPermission,
  },
}));

vi.mock('@/db/pool.js', () => ({
  pool: {
    query: mockPoolQuery,
    connect: vi.fn(),
  },
}));

vi.mock('@/modules/prescriptions/prescriptions.service.js', () => ({
  prescriptionsService: {
    canAccessPrescription: mockCanAccessPrescription,
  },
}));

import { errorHandler } from '@/http/middleware/errorHandler.js';
import { patientsRouter } from '@/modules/patients/patients.routes.js';
import { profileRouter } from '@/modules/profile/profile.routes.js';
import { proxyRouter } from '@/modules/proxy/proxy.routes.js';
import { s3Service } from '@/modules/s3/s3.service.js';

async function dispatchRouter(
  router: any,
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string>; body: any }> {
  return new Promise((resolve, reject) => {
    const resHeaders: Record<string, string> = {};
    let settled = false;

    const parsed = new URL(url, 'http://localhost');
    const query: Record<string, string> = {};
    parsed.searchParams.forEach((v, k) => {
      query[k] = v;
    });

    const req = {
      method: 'GET',
      url,
      originalUrl: url,
      path: parsed.pathname,
      headers,
      query,
      params: {},
      body: {},
    } as unknown as Request;

    const finish = (statusCode: number, body: unknown) => {
      if (!settled) {
        settled = true;
        resolve({ status: statusCode, headers: resHeaders, body });
      }
    };

    const chunks: Buffer[] = [];
    const resStream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        callback();
      },
      final(callback) {
        finish(resObj.statusCode, Buffer.concat(chunks));
        callback();
      },
    });

    const resObj = Object.assign(resStream, {
      statusCode: 200,
      setHeader(k: string, v: string | string[]) {
        resHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
        return this;
      },
      getHeader(k: string) {
        return resHeaders[k.toLowerCase()];
      },
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: unknown) {
        finish(this.statusCode, payload);
        return this;
      },
      send(payload: unknown) {
        finish(this.statusCode, payload);
        return this;
      },
      redirect(targetUrl: string) {
        resHeaders['location'] = targetUrl;
        finish(302, targetUrl);
        return this;
      },
    });
    const res = resObj as unknown as Response;

    router(req, res, (err?: unknown) => {
      if (err) {
        errorHandler(err, req, res, () => {
          if (!settled) reject(err);
        });
      } else if (!settled) {
        finish(resObj.statusCode, undefined);
      }
    });
  });
}

describe('Image proxy path traversal, auth, SSRF, and authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockVerifyAccessToken.mockReturnValue({ sub: 'user-1', tokenVersion: 1 });
    mockFindAuthContextById.mockResolvedValue({
      id: 'user-1',
      email: 'patient@example.com',
      role: 'patient',
      rbacRole: 'PATIENT',
      tokenVersion: 1,
    });
    mockHasPermission.mockResolvedValue(false);
    mockPoolQuery.mockResolvedValue({ rows: [] });
    mockCanAccessPrescription.mockResolvedValue(false);
  });

  describe('Proxy traversal & S3-only storage checks', () => {
    it('rejects traversal paths and absolute escapes via /proxy/image without touching disk', async () => {
      const dangerousKeys = [
        '../../.env',
        '..\\..\\package.json',
        'uploads/../../.env',
        'branding/../../../etc/passwd',
        'C:\\Windows\\System32\\drivers\\etc\\hosts',
        '\\\\server\\share\\secret.txt',
        'uploads/logo.png\0.jpg',
        '.',
        '..',
      ];

      expect((s3Service as unknown as Record<string, unknown>)['getLocalFilePath']).toBeUndefined();
      expect((s3Service as unknown as Record<string, unknown>)['hasLocalFile']).toBeUndefined();

      for (const k of dangerousKeys) {
        const res = await dispatchRouter(
          proxyRouter,
          `/image?key=${encodeURIComponent(k)}`,
          { authorization: 'Bearer valid' },
        );
        expect(res.status).toBe(400);
      }
    });
  });

  describe('Route authentication enforcement', () => {
    it('returns 401 when unauthenticated on /proxy/image, /patients/proxy-image, and /profile/media-proxy', async () => {
      const r1 = await dispatchRouter(proxyRouter, '/image?key=branding/logo.png');
      const r2 = await dispatchRouter(patientsRouter, '/proxy-image?key=branding/logo.png');
      const r3 = await dispatchRouter(profileRouter, '/media-proxy?key=branding/logo.png');

      expect(r1.status).toBe(401);
      expect(r2.status).toBe(401);
      expect(r3.status).toBe(401);
    });
  });

  describe('Path traversal & arbitrary URL fetch blocking', () => {
    it('rejects .. traversal and encoded %2e%2e traversal with 400', async () => {
      const r1 = await dispatchRouter(proxyRouter, '/image?key=../../.env', {
        authorization: 'Bearer valid',
      });
      const r2 = await dispatchRouter(proxyRouter, '/image?key=%2e%2e%2f%2e%2e%2f.env', {
        authorization: 'Bearer valid',
      });

      expect(r1.status).toBe(400);
      expect(r2.status).toBe(400);
    });

    it('rejects arbitrary external, internal, and file: URLs with 400 (no SSRF fetch)', async () => {
      const blockedUrls = [
        'http://169.254.169.254/latest/meta-data/',
        'http://127.0.0.1:5000/api/users',
        'https://evil.attacker.com/exfil.png',
        'https://drive.google.com/file/d/12345',
        'file:///etc/passwd',
      ];

      for (const u of blockedUrls) {
        const res = await dispatchRouter(
          proxyRouter,
          `/image?url=${encodeURIComponent(u)}`,
          { authorization: 'Bearer valid' },
        );
        expect(res.status, `Expected ${u} to return 400`).toBe(400);
      }
    });
  });

  describe('Key-level caller authorization', () => {
    // Medical and personal files are served only through a short-lived signed S3
    // link (S3 checks it), never by key, whoever asks. See fileLinks.test.ts.
    it('refuses lab reports and staff documents by key, and finds nothing for an unknown key', async () => {
      const streamSpy = vi
        .spyOn(s3Service, 'getObjectStream')
        .mockRejectedValue(Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' }));

      const otherReport = await dispatchRouter(
        proxyRouter,
        '/image?key=lab_reports/other-patient-id/result.pdf',
        { authorization: 'Bearer valid' },
      );
      const staffDoc = await dispatchRouter(
        proxyRouter,
        '/image?key=staff_documents/staff-1/aadhaar.pdf',
        { authorization: 'Bearer valid' },
      );
      const unknownPrefix = await dispatchRouter(
        proxyRouter,
        '/image?key=secrets/db.dump',
        { authorization: 'Bearer valid' },
      );

      expect(otherReport.status).toBe(403);
      expect(staffDoc.status).toBe(403);
      expect(unknownPrefix.status).toBe(404);
      // The private files were refused before storage was touched.
      expect(streamSpy.mock.calls.map(([key]) => key)).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/lab_reports|staff_documents/)]),
      );
      streamSpy.mockRestore();
    });

    it('denies staff without MEDICAL_RECORDS read permission from streaming lab reports', async () => {
      mockFindAuthContextById.mockResolvedValue({
        id: 'staff-1',
        email: 'frontdesk@example.com',
        role: 'admin',
        rbacRole: 'Front Desk',
        tokenVersion: 1,
      });
      mockHasPermission.mockResolvedValue(false);

      const res = await dispatchRouter(
        proxyRouter,
        '/image?key=lab_reports/pat-1/report.pdf',
        { authorization: 'Bearer valid' },
      );

      expect(res.status).toBe(403);
    });

    it('needs a signed link even for the caller\'s own lab report, and streams shared branding', async () => {
      const streamSpy = vi.spyOn(s3Service, 'getObjectStream').mockResolvedValue({
        stream: Readable.from([Buffer.from('PNG')]),
        contentType: 'image/png',
      });

      const ownReport = await dispatchRouter(
        proxyRouter,
        '/image?key=lab_reports/pat-1/report.png',
        { authorization: 'Bearer valid' },
      );
      expect(ownReport.status).toBe(403);
      expect(streamSpy).not.toHaveBeenCalled();

      const brandingRes = await dispatchRouter(
        proxyRouter,
        '/image?key=branding/logos/logo.png',
        { authorization: 'Bearer valid' },
      );
      expect(brandingRes.status).toBe(200);

      streamSpy.mockRestore();
    });
  });
});
