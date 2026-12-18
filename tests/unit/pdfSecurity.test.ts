import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockVerifyAccessToken,
  mockFindAuthContextById,
  mockHasPermission,
  mockGetPatientHistoryPdf,
  mockGetPrescriptionById,
  mockCanAccessPrescription,
  mockGeneratePrescriptionPdf,
  mockPoolQuery,
  mockLaunch,
} = vi.hoisted(() => ({
  mockVerifyAccessToken: vi.fn(),
  mockFindAuthContextById: vi.fn(),
  mockHasPermission: vi.fn(),
  mockGetPatientHistoryPdf: vi.fn(),
  mockGetPrescriptionById: vi.fn(),
  mockCanAccessPrescription: vi.fn(),
  mockGeneratePrescriptionPdf: vi.fn(),
  mockPoolQuery: vi.fn(),
  mockLaunch: vi.fn(),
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

vi.mock('@/modules/patient_timelines/patientTimelines.service.js', () => ({
  patientTimelinesService: {
    getPatientHistoryPdf: mockGetPatientHistoryPdf,
  },
}));

vi.mock('@/modules/prescriptions/prescriptions.service.js', () => ({
  prescriptionsService: {
    getPrescriptionById: mockGetPrescriptionById,
    canAccessPrescription: mockCanAccessPrescription,
    generatePrescriptionPdf: mockGeneratePrescriptionPdf,
    generatePrescriptionHtml: vi.fn(),
  },
}));

vi.mock('@/db/pool.js', () => ({
  pool: {
    query: mockPoolQuery,
    connect: vi.fn(),
  },
}));

vi.mock('@/modules/s3/s3.service.js', () => ({
  s3Service: {
    getLocalFilePath: (key: string) => path.resolve(process.cwd(), 'uploads', key),
    getObjectStream: vi.fn().mockRejectedValue(new Error('No S3 in unit test')),
  },
}));

vi.mock('puppeteer', () => ({
  default: {
    launch: mockLaunch,
  },
}));

import { errorHandler } from '@/http/middleware/errorHandler.js';
import {
  configureSafePdfPage,
  PrescriptionTemplatesService,
} from '@/modules/prescription_templates/prescription_templates.service.js';
import { prescriptionsRouter } from '@/modules/prescriptions/prescriptions.routes.js';
import { prescriptionsService } from '@/modules/prescriptions/prescriptions.service.js';
import { s3Service } from '@/modules/s3/s3.service.js';

async function dispatchRouter(options: {
  method: 'GET' | 'POST';
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; headers: Record<string, string>; body: any }> {
  return new Promise((resolve, reject) => {
    const resHeaders: Record<string, string> = {};
    let settled = false;
    const req = {
      method: options.method,
      url: options.url,
      originalUrl: `/api/prescriptions${options.url}`,
      path: options.url.split('?')[0],
      headers: options.headers ?? {},
      query: {},
      params: {},
      body: options.body ?? {},
    } as unknown as Request;

    const resObj = {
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
        if (!settled) {
          settled = true;
          resolve({ status: this.statusCode, headers: resHeaders, body: payload });
        }
        return this;
      },
      send(payload: unknown) {
        if (!settled) {
          settled = true;
          resolve({ status: this.statusCode, headers: resHeaders, body: payload });
        }
        return this;
      },
    };
    const res = resObj as unknown as Response;

    prescriptionsRouter(req, res, (err?: unknown) => {
      if (err) {
        errorHandler(err, req, res, () => {
          if (!settled) reject(err);
        });
      } else if (!settled) {
        resolve({ status: resObj.statusCode, headers: resHeaders, body: undefined });
      }
    });
  });
}

describe('PDF rendering security controls', () => {
  const createdTempFiles: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    mockVerifyAccessToken.mockReturnValue({ sub: 'user-1', tokenVersion: 1 });
    mockFindAuthContextById.mockResolvedValue({
      id: 'user-1',
      email: 'doctor@example.com',
      role: 'doctor',
      rbacRole: 'Doctor',
      tokenVersion: 1,
    });
    mockHasPermission.mockResolvedValue(true);
    mockGetPatientHistoryPdf.mockResolvedValue(Buffer.from('%PDF-SERVER-PATIENT'));
    mockGetPrescriptionById.mockResolvedValue({ id: 'rx-1', patient_id: 'pat-1' });
    mockCanAccessPrescription.mockResolvedValue(true);
    mockGeneratePrescriptionPdf.mockResolvedValue({
      pdfBuffer: Buffer.from('%PDF-SERVER-RX'),
      filename: 'Prescription_Test.pdf',
    });
    vi.mocked(prescriptionsService.generatePrescriptionHtml).mockResolvedValue('<html><body>Rx</body></html>');
  });

  afterEach(() => {
    for (const filePath of createdTempFiles.splice(0)) {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch {}
    }
  });

  describe('Route authentication & authorization (/api/prescriptions/render-pdf)', () => {
    it('rejects unauthenticated requests with 401', async () => {
      const res = await dispatchRouter({
        method: 'POST',
        url: '/render-pdf',
        body: { patientId: 'pat-1' },
      });

      expect(res.status).toBe(401);
    });

    it('rejects unauthenticated GET /:id/pdf and /:id/html with 401', async () => {
      const pdfRes = await dispatchRouter({ method: 'GET', url: '/rx-1/pdf' });
      const htmlRes = await dispatchRouter({ method: 'GET', url: '/rx-1/html' });

      expect(pdfRes.status).toBe(401);
      expect(htmlRes.status).toBe(401);
    });

    it('rejects GET /:id/pdf and /:id/html with 403 when caller does not own the prescription', async () => {
      mockFindAuthContextById.mockResolvedValue({
        id: 'patient-2',
        email: 'other@example.com',
        role: 'patient',
        rbacRole: 'PATIENT',
        tokenVersion: 1,
      });
      mockCanAccessPrescription.mockResolvedValue(false);

      const pdfRes = await dispatchRouter({
        method: 'GET',
        url: '/rx-1/pdf',
        headers: { authorization: 'Bearer valid-token' },
      });
      const htmlRes = await dispatchRouter({
        method: 'GET',
        url: '/rx-1/html',
        headers: { authorization: 'Bearer valid-token' },
      });

      expect(pdfRes.status).toBe(403);
      expect(htmlRes.status).toBe(403);
    });

    it('rejects unauthenticated and unauthorized POST /schedule/check-reminders', async () => {
      const unauthRes = await dispatchRouter({
        method: 'POST',
        url: '/schedule/check-reminders',
      });
      expect(unauthRes.status).toBe(401);

      mockHasPermission.mockResolvedValue(false);
      const forbiddenRes = await dispatchRouter({
        method: 'POST',
        url: '/schedule/check-reminders',
        headers: { authorization: 'Bearer valid-token' },
      });
      expect(forbiddenRes.status).toBe(403);
      expect(mockHasPermission).toHaveBeenCalledWith('Doctor', 'PRESCRIPTIONS', 'manage', undefined, {});
    });

    it('rejects authenticated users without permission with 403', async () => {
      mockHasPermission.mockResolvedValue(false);
      const res = await dispatchRouter({
        method: 'POST',
        url: '/render-pdf',
        headers: { authorization: 'Bearer valid-token' },
        body: { patientId: 'pat-1' },
      });

      expect(res.status).toBe(403);
    });

    it('rejects arbitrary raw HTML payloads even when authenticated and authorized', async () => {
      const res = await dispatchRouter({
        method: 'POST',
        url: '/render-pdf',
        headers: { authorization: 'Bearer valid-token' },
        body: {
          html: '<html><body><img src="../../.env" /><script>fetch("http://evil")</script></body></html>',
        },
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Raw HTML rendering is not permitted/i);
    });

    it('renders patient dossier using server-side template when patientId is provided', async () => {
      const res = await dispatchRouter({
        method: 'POST',
        url: '/render-pdf',
        headers: { authorization: 'Bearer valid-token' },
        body: { patientId: 'pat-1', filename: 'Dossier.pdf' },
      });

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('application/pdf');
      expect(mockGetPatientHistoryPdf).toHaveBeenCalledWith('pat-1');
    });

    it('renders prescription using server-side template when prescriptionId is provided', async () => {
      const res = await dispatchRouter({
        method: 'POST',
        url: '/render-pdf',
        headers: { authorization: 'Bearer valid-token' },
        body: { prescriptionId: 'rx-1' },
      });

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('application/pdf');
      expect(mockGeneratePrescriptionPdf).toHaveBeenCalledWith('rx-1');
    });
  });

  describe('resolveImageBuffer path & scheme restrictions', () => {
    it('blocks file: URLs, path traversal, repo files, and internal metadata URLs', async () => {
      const blockedInputs = [
        'file:///etc/passwd',
        'file://C:/Windows/System32/drivers/etc/hosts',
        '../../.env',
        'uploads/../../.env',
        '/etc/passwd',
        'src/config/env.ts',
        'package.json',
        'http://169.254.169.254/latest/meta-data/',
        'http://127.0.0.1:5000/api/health',
        'https://localhost/secret.png',
        '/api/proxy/image?key=../../.env',
        'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
      ];

      for (const src of blockedInputs) {
        const result = await PrescriptionTemplatesService.resolveImageBuffer(src);
        expect(result, `Expected ${src} to be rejected`).toBeNull();
      }
    });

    it('blocks non-image files even inside uploads/', async () => {
      const uploadsDir = path.resolve(process.cwd(), 'uploads');
      fs.mkdirSync(uploadsDir, { recursive: true });
      const txtFile = path.join(uploadsDir, 'secret-test.txt');
      fs.writeFileSync(txtFile, 'TOP_SECRET=1');
      createdTempFiles.push(txtFile);

      const result = await PrescriptionTemplatesService.resolveImageBuffer('secret-test.txt');
      expect(result).toBeNull();
    });

    // Files are kept in S3 only; a saved /uploads/... path is read from S3, never from disk.
    it('allows stored images from S3 and valid data:image URLs', async () => {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      vi.mocked(s3Service.getObjectStream).mockResolvedValueOnce({
        stream: Readable.from([pngBytes]),
        contentType: 'image/png',
      } as never);

      const fromStorage = await PrescriptionTemplatesService.resolveImageBuffer('/uploads/logo-test-safe.png');
      expect(fromStorage).not.toBeNull();
      expect(fromStorage?.mimeType).toBe('image/png');
      expect(fromStorage?.buffer.equals(pngBytes)).toBe(true);

      const fromDataUrl = await PrescriptionTemplatesService.resolveImageBuffer(
        'data:image/png;base64,iVBORw0KGgo=',
      );
      expect(fromDataUrl).not.toBeNull();
      expect(fromDataUrl?.mimeType).toBe('image/png');
    });
  });

  describe('Puppeteer JS disabling & request interception', () => {
    it('disables JavaScript and blocks file: and network requests in configureSafePdfPage', async () => {
      let requestHandler: ((req: any) => void) | undefined;
      const mockPage = {
        setJavaScriptEnabled: vi.fn().mockResolvedValue(undefined),
        setRequestInterception: vi.fn().mockResolvedValue(undefined),
        on: vi.fn((event: string, cb: (req: any) => void) => {
          if (event === 'request') requestHandler = cb;
        }),
      };

      await configureSafePdfPage(mockPage as any);

      expect(mockPage.setJavaScriptEnabled).toHaveBeenCalledWith(false);
      expect(mockPage.setRequestInterception).toHaveBeenCalledWith(true);
      expect(requestHandler).toBeTypeOf('function');

      const makeReq = (url: string) => ({
        url: () => url,
        continue: vi.fn().mockResolvedValue(undefined),
        abort: vi.fn().mockResolvedValue(undefined),
      });

      const docReq = makeReq('about:blank');
      requestHandler!(docReq);
      expect(docReq.continue).toHaveBeenCalledTimes(1);
      expect(docReq.abort).not.toHaveBeenCalled();

      const dataReq = makeReq('data:image/png;base64,AAAA');
      requestHandler!(dataReq);
      expect(dataReq.continue).toHaveBeenCalledTimes(1);
      expect(dataReq.abort).not.toHaveBeenCalled();

      for (const blockedUrl of [
        'file:///etc/passwd',
        'FILE://C:/secrets.txt',
        'http://127.0.0.1:5000/api/users',
        'https://evil.example.com/collect',
        'ws://evil.example.com/socket',
      ]) {
        const blockedReq = makeReq(blockedUrl);
        requestHandler!(blockedReq);
        expect(blockedReq.abort).toHaveBeenCalledWith('blockedbyclient');
        expect(blockedReq.continue).not.toHaveBeenCalled();
      }
    });

    it('configures Puppeteer interception and disabled JS inside generatePdfBuffer', async () => {
      const mockPage = {
        setJavaScriptEnabled: vi.fn().mockResolvedValue(undefined),
        setRequestInterception: vi.fn().mockResolvedValue(undefined),
        on: vi.fn(),
        setContent: vi.fn().mockResolvedValue(undefined),
        pdf: vi.fn().mockResolvedValue(Uint8Array.from([1, 2, 3])),
      };
      const mockBrowser = {
        newPage: vi.fn().mockResolvedValue(mockPage),
        close: vi.fn().mockResolvedValue(undefined),
      };
      mockLaunch.mockResolvedValue(mockBrowser);

      const buf = await PrescriptionTemplatesService.generatePdfBuffer('<html><body>Hi</body></html>');
      expect(buf).toEqual(Buffer.from([1, 2, 3]));
      expect(mockPage.setJavaScriptEnabled).toHaveBeenCalledWith(false);
      expect(mockPage.setRequestInterception).toHaveBeenCalledWith(true);
      expect(mockPage.setContent).toHaveBeenCalledWith(
        '<html><body>Hi</body></html>',
        { waitUntil: 'load', timeout: 30000 },
      );
      expect(mockBrowser.close).toHaveBeenCalledTimes(1);
    });
  });
});
