import express, {type NextFunction, type Request, type Response} from 'express';
import request from 'supertest';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const LAB_A = '11111111-1111-4111-8111-111111111111';
const LAB_B = '22222222-2222-4222-8222-222222222222';
const S3 = 'https://s3.ap-south-2.amazonaws.com/dr-bucket';

const {appSettings, mockQuery, mockUploadBuffer, mockDeleteFile} = vi.hoisted(
  () => {
    /** A small in-memory app_settings table (key -> value). */
    const appSettings = new Map<string, string>();
    const mockQuery = vi.fn((sql: string, params: unknown[] = []) => {
      const text = sql.replace(/\s+/g, ' ');
      if (
        text.startsWith('SELECT key, value FROM app_settings WHERE key = ANY')
      ) {
        const keys = params[0] as string[];
        return Promise.resolve({
          rows: keys
            .filter(key => appSettings.has(key))
            .map(key => ({key, value: appSettings.get(key)})),
        });
      }
      if (text.startsWith('INSERT INTO app_settings')) {
        appSettings.set(String(params[0]), String(params[1]));
        return Promise.resolve({rows: []});
      }
      if (text.startsWith('DELETE FROM app_settings WHERE key = ANY')) {
        for (const key of params[0] as string[]) appSettings.delete(key);
        return Promise.resolve({rows: []});
      }
      return Promise.resolve({rows: []});
    });
    const mockUploadBuffer = vi.fn((key: string) =>
      Promise.resolve({
        key,
        fileUrl: `https://s3.ap-south-2.amazonaws.com/dr-bucket/${key}`,
      }),
    );
    const mockDeleteFile = vi.fn(() => Promise.resolve());
    return {appSettings, mockQuery, mockUploadBuffer, mockDeleteFile};
  },
);

vi.mock('@/db/pool.js', () => ({
  pool: {
    query: mockQuery,
    connect: vi.fn(() => Promise.resolve({query: mockQuery, release: vi.fn()})),
  },
}));
vi.mock('@/modules/s3/s3.service.js', () => ({
  s3Service: {
    uploadBuffer: mockUploadBuffer,
    deleteFile: mockDeleteFile,
    getReadUrl: (key: string) =>
      Promise.resolve(`https://signed.example/${key}?X-Amz-Signature=abc`),
    getObjectStream: vi.fn(async () => {
      const {Readable} = await import('node:stream');
      return {
        stream: Readable.from([Buffer.from('png-bytes')]),
        contentType: 'image/png',
      };
    }),
    getBucketName: () => 'dr-bucket',
  },
}));
// The signed-in lab is the one named by the test header (no header: signed out).
vi.mock('@/modules/lab_portal/lab_portal.middleware.js', async () => {
  const {UnauthorizedError} = await import('@/http/errors.js');
  return {
    requireLabPortalAuth: (
      req: Request,
      _res: Response,
      next: NextFunction,
    ) => {
      const labId = req.headers['x-test-lab'];
      if (typeof labId !== 'string') {
        next(
          new UnauthorizedError('Missing or malformed Authorization header.'),
        );
        return;
      }
      (req as Request & {labUser?: unknown}).labUser = {
        userId: `user-${labId}`,
        labId,
        username: 'lab',
        email: 'lab@example.test',
        type: 'LAB_PORTAL_CLIENT',
      };
      next();
    },
  };
});

import {labPortalRouter} from '@/modules/lab_portal/lab_portal.routes.js';

const app = express();
app.use(express.json());
app.use('/lab-portal', labPortalRouter);
app.use(
  (
    err: {statusCode?: number; status?: number; message: string},
    _req: Request,
    res: Response,
    _next: NextFunction,
  ) => {
    res.status(err.statusCode ?? err.status ?? 500).json({error: err.message});
  },
);

/** A real 1x1 PNG, so the upload passes content validation. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);

const upload = (
  lab: string | null,
  file = PNG,
  filename = 'lab logo.png',
  contentType = 'image/png',
) => {
  const req = request(app).post('/lab-portal/settings/logo');
  if (lab) req.set('x-test-lab', lab);
  return req.attach('logo', file, {filename, contentType});
};
const NO_LOGO = {
  logoUrl: '',
  logoDisplayUrl: '',
  activeVersion: 'original',
  original: {url: '', displayUrl: ''},
  cropped: {url: '', displayUrl: ''},
};
const uploadCropped = (lab: string) =>
  request(app)
    .post('/lab-portal/settings/logo')
    .set('x-test-lab', lab)
    .field('version', 'cropped')
    .attach('logo', PNG, {
      filename: 'cropped-logo.png',
      contentType: 'image/png',
    });
const setActive = (lab: string, version: unknown) =>
  request(app)
    .put('/lab-portal/settings/logo/active')
    .set('x-test-lab', lab)
    .send({version});
const getLogo = (lab: string) =>
  request(app).get('/lab-portal/settings/logo').set('x-test-lab', lab);

describe('Client Portal logo, set by each lab in its own portal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    appSettings.clear();
  });

  it('stores the logo for the signed-in lab only, in its own folder', async () => {
    const res = await upload(LAB_A);
    expect(res.status).toBe(200);
    const key = mockUploadBuffer.mock.calls[0]?.[0] ?? '';
    expect(key.startsWith(`branding/client-portal-logos/${LAB_A}/logo-`)).toBe(
      true,
    );
    expect(key.endsWith('-lab_logo.png')).toBe(true);
    expect(appSettings.get(`client_portal_logo_url:${LAB_A}`)).toBe(
      res.body.logoUrl,
    );
    expect(res.body.logoDisplayUrl).toBe(
      `https://signed.example/${key}?X-Amz-Signature=abc`,
    );
  });

  it('one lab changing its logo leaves other labs and the Admin App logo alone', async () => {
    appSettings.set('logo_url', `${S3}/branding/logos/admin.png`);
    await upload(LAB_A);
    expect((await getLogo(LAB_B)).body).toEqual(NO_LOGO);
    expect(appSettings.get('logo_url')).toBe(`${S3}/branding/logos/admin.png`);

    await request(app)
      .delete('/lab-portal/settings/logo')
      .set('x-test-lab', LAB_B);
    expect((await getLogo(LAB_A)).body.logoUrl).toContain(
      `/client-portal-logos/${LAB_A}/`,
    );
    expect(appSettings.get('logo_url')).toBe(`${S3}/branding/logos/admin.png`);
  });

  it('reset returns the lab to the default logo and removes the old file', async () => {
    await upload(LAB_A);
    const key = mockUploadBuffer.mock.calls[0]?.[0];
    const res = await request(app)
      .delete('/lab-portal/settings/logo')
      .set('x-test-lab', LAB_A);
    expect(res.status).toBe(200);
    expect((await getLogo(LAB_A)).body).toEqual(NO_LOGO);
    expect(mockDeleteFile).toHaveBeenCalledWith(key);
  });

  it('a new upload replaces the old file', async () => {
    await upload(LAB_A);
    const first = mockUploadBuffer.mock.calls[0]?.[0];
    await upload(LAB_A, PNG, 'second.png');
    expect(mockDeleteFile).toHaveBeenCalledWith(first);
  });

  it('needs a Client Portal session, checked before the file is read', async () => {
    expect((await upload(null, SVG, 'x.svg', 'image/svg+xml')).status).toBe(
      401,
    );
    expect((await request(app).get('/lab-portal/settings/logo')).status).toBe(
      401,
    );
    expect(
      (await request(app).delete('/lab-portal/settings/logo')).status,
    ).toBe(401);
    expect(
      (await request(app).get('/lab-portal/settings/logo/file')).status,
    ).toBe(401);
    expect(mockUploadBuffer).not.toHaveBeenCalled();
  });

  it('rejects an SVG, whatever it is called', async () => {
    expect((await upload(LAB_A, SVG, 'logo.png', 'image/png')).status).toBe(
      400,
    );
    expect(mockUploadBuffer).not.toHaveBeenCalled();
  });

  it('never shows or reads a file outside the lab’s own logo folder', async () => {
    appSettings.set(
      `client_portal_logo_url:${LAB_A}`,
      `${S3}/branding/client-portal-logos/${LAB_B}/logo.png`,
    );
    expect((await getLogo(LAB_A)).body).toEqual(NO_LOGO);
    expect(
      (
        await request(app)
          .get('/lab-portal/settings/logo/file')
          .set('x-test-lab', LAB_A)
      ).status,
    ).toBe(404);
  });

  it('serves the lab’s own logo file for the crop tool', async () => {
    await upload(LAB_A);
    const res = await request(app)
      .get('/lab-portal/settings/logo/file')
      .set('x-test-lab', LAB_A);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('image/png');
  });

  it('the signed-out pages get only a link to a lab’s logo', async () => {
    await upload(LAB_A);
    const res = await request(app).get(`/lab-portal/branding/${LAB_A}`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(['logoDisplayUrl']);
    expect(res.body.logoDisplayUrl).toContain(`/client-portal-logos/${LAB_A}/`);
    expect(
      (await request(app).get(`/lab-portal/branding/${LAB_B}`)).body,
    ).toEqual({logoDisplayUrl: ''});
    expect(
      (await request(app).get('/lab-portal/branding/not-a-lab')).status,
    ).toBe(400);
  });
});

describe('Original and cropped versions, with the active one chosen, as in the Admin App', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    appSettings.clear();
  });

  it('a cropped version becomes active; the original is kept', async () => {
    const original = (await upload(LAB_A)).body.logoUrl as string;
    const res = await uploadCropped(LAB_A);
    expect(res.status).toBe(200);
    expect(res.body.activeVersion).toBe('cropped');
    expect(res.body.original.url).toBe(original);
    expect(res.body.cropped.url).toContain(
      `/client-portal-logos/${LAB_A}/cropped-`,
    );
    expect(res.body.logoUrl).toBe(res.body.cropped.url);
    expect(appSettings.get(`client_portal_logo_url:${LAB_A}`)).toBe(
      res.body.cropped.url,
    );
    expect(mockDeleteFile).not.toHaveBeenCalled();
  });

  it('switches the active version between original and cropped', async () => {
    const original = (await upload(LAB_A)).body.logoUrl as string;
    const cropped = (await uploadCropped(LAB_A)).body.logoUrl as string;

    let res = await setActive(LAB_A, 'original');
    expect(res.body.activeVersion).toBe('original');
    expect(appSettings.get(`client_portal_logo_url:${LAB_A}`)).toBe(original);
    expect(
      (await request(app).get(`/lab-portal/branding/${LAB_A}`)).body
        .logoDisplayUrl,
    ).toContain(original.split('/dr-bucket/')[1]);

    res = await setActive(LAB_A, 'cropped');
    expect(res.body.activeVersion).toBe('cropped');
    expect(appSettings.get(`client_portal_logo_url:${LAB_A}`)).toBe(cropped);
  });

  it('refuses to activate a version that does not exist, or an unknown one', async () => {
    await upload(LAB_A);
    expect((await setActive(LAB_A, 'cropped')).status).toBe(404);
    expect((await setActive(LAB_A, 'other')).status).toBe(400);
    expect((await uploadCropped(LAB_B)).status).toBe(400);
  });

  it('removing the cropped version makes the original active again', async () => {
    const original = (await upload(LAB_A)).body.logoUrl as string;
    await uploadCropped(LAB_A);
    const croppedKey = mockUploadBuffer.mock.calls[1]?.[0];
    const res = await request(app)
      .delete('/lab-portal/settings/logo/cropped')
      .set('x-test-lab', LAB_A);
    expect(res.body.activeVersion).toBe('original');
    expect(res.body.cropped.url).toBe('');
    expect(res.body.logoUrl).toBe(original);
    expect(mockDeleteFile).toHaveBeenCalledWith(croppedKey);
  });

  it('a new original drops the old original and its cropped version', async () => {
    await upload(LAB_A);
    await uploadCropped(LAB_A);
    const [first, cropped] = mockUploadBuffer.mock.calls.map(c => c[0]);
    const res = await upload(LAB_A, PNG, 'new.png');
    expect(res.body.activeVersion).toBe('original');
    expect(res.body.cropped.url).toBe('');
    expect(mockDeleteFile).toHaveBeenCalledWith(first);
    expect(mockDeleteFile).toHaveBeenCalledWith(cropped);
  });

  it('a logo saved before versions existed is the original', async () => {
    const url = `${S3}/branding/client-portal-logos/${LAB_A}/logo-old.png`;
    appSettings.set(`client_portal_logo_url:${LAB_A}`, url);
    const res = await getLogo(LAB_A);
    expect(res.body.activeVersion).toBe('original');
    expect(res.body.original.url).toBe(url);
    expect(res.body.logoUrl).toBe(url);
  });

  it('switching versions needs a session; other labs are not touched', async () => {
    await upload(LAB_A);
    await uploadCropped(LAB_A);
    expect(
      (
        await request(app)
          .put('/lab-portal/settings/logo/active')
          .send({version: 'original'})
      ).status,
    ).toBe(401);
    expect(
      (await request(app).delete('/lab-portal/settings/logo/cropped')).status,
    ).toBe(401);
    await request(app)
      .delete('/lab-portal/settings/logo/cropped')
      .set('x-test-lab', LAB_B);
    expect((await getLogo(LAB_A)).body.activeVersion).toBe('cropped');
  });
});
