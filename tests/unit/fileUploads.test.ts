import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { setFileResponseHeaders } from '@/http/fileResponse.js';
import { errorHandler } from '@/http/middleware/errorHandler.js';
import { uploadSingle } from '@/http/middleware/uploadSingle.js';
import {
  ADMIN_CHAT_FILE_TYPES,
  detectFileType,
  IMAGE_FILE_TYPES,
  imageExtensionForUpload,
  LAB_REPORT_FILE_TYPES,
  mimeTypeFromFileName,
  STAFF_DOCUMENT_FILE_TYPES,
  validateFileContent,
} from '@/modules/chat/fileValidation.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const PDF = Buffer.from('%PDF-1.7\n');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]);
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00]);
const MP4 = Buffer.from('\0\0\0\x20ftypisom', 'latin1');

function app() {
  const server = express();
  server.post(
    '/image',
    uploadSingle('file', { allowed: IMAGE_FILE_TYPES, maxBytes: 1024 * 1024 }),
    (req, res) => {
      res.json({ mimetype: req.file?.mimetype, name: req.file?.originalname });
    },
  );
  server.use(errorHandler);
  return server;
}

describe('uploadSingle', () => {
  it('accepts a real image', async () => {
    const res = await request(app())
      .post('/image')
      .attach('file', PNG, { filename: 'logo.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ mimetype: 'image/png', name: 'logo.png' });
  });

  it.each([
    ['declared as SVG', 'logo.svg', 'image/svg+xml'],
    ['named .svg but declared as PNG', 'logo.svg', 'image/png'],
    ['renamed and declared as PNG', 'logo.png', 'image/png'],
  ])('rejects an SVG %s', async (_case, filename, contentType) => {
    const res = await request(app()).post('/image').attach('file', SVG, { filename, contentType });
    expect(res.status).toBe(400);
  });

  it('replaces the client type and name with what the content really is', async () => {
    const res = await request(app())
      .post('/image')
      .attach('file', PNG, { filename: 'photo.jpg', contentType: 'image/jpeg' });
    expect(res.body).toEqual({ mimetype: 'image/png', name: 'photo.jpg.png' });
  });

  it('rejects a valid file of a type this route does not take', async () => {
    const res = await request(app())
      .post('/image')
      .attach('file', PDF, { filename: 'a.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(400);
  });

  it('rejects a second file and an oversized file with a 400', async () => {
    const two = await request(app()).post('/image').attach('file', PNG, 'a.png').attach('file', PNG, 'b.png');
    expect(two.status).toBe(400);

    const big = Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]);
    const large = await request(app()).post('/image').attach('file', big, 'a.png');
    expect(large.status).toBe(400);
    expect(large.body.error).toContain('1 MB');
  });
});

describe('file type detection', () => {
  it('tells formats with a shared signature apart', () => {
    expect(detectFileType(OLE, 'cv.doc')).toBe('doc');
    expect(detectFileType(OLE, 'data.xls')).toBe('xls');
    expect(detectFileType(Buffer.from('PK\x03\x04'), 'cv.docx')).toBe('docx');
    expect(detectFileType(Buffer.from('PK\x03\x04'), 'archive.zip')).toBeNull();
  });

  it('accepts browser voice notes but not video', () => {
    expect(detectFileType(WEBM, 'voice.webm', 'audio/webm;codecs=opus')).toBe('webm');
    expect(detectFileType(MP4, 'voice.mp4', 'audio/mp4')).toBe('m4a');
    expect(detectFileType(MP4, 'clip.mp4', 'video/mp4')).toBeNull();
  });

  it('applies each list', () => {
    const staff = { allowed: STAFF_DOCUMENT_FILE_TYPES };
    expect(validateFileContent(OLE, 'cv.doc', 'application/msword', staff).mimeType).toBe('application/msword');
    expect(() => validateFileContent(OLE, 'cv.doc', '', { allowed: LAB_REPORT_FILE_TYPES })).toThrow('PDF, JPG, PNG');
    expect(() => validateFileContent(SVG, 'a.svg', 'image/svg+xml', { allowed: ADMIN_CHAT_FILE_TYPES })).toThrow();
  });

  it('only signs uploads for photos', () => {
    expect(imageExtensionForUpload('image/jpg')).toBe('jpg');
    expect(imageExtensionForUpload('image/JPEG')).toBe('jpg');
    expect(() => imageExtensionForUpload('image/svg+xml')).toThrow();
    expect(() => imageExtensionForUpload('text/html')).toThrow();
  });
});

describe('serving files', () => {
  it.each([
    ['a.png', 'image/png'],
    ['a.html', 'application/octet-stream'],
    ['a.svg', 'application/octet-stream'],
  ])('sends %s as a download typed %s', async (file, type) => {
    const server = express();
    server.get('/f', (_req, res) => {
      setFileResponseHeaders(res, mimeTypeFromFileName(file));
      res.end('x');
    });
    const res = await request(server).get('/f');
    expect(res.headers['content-type']).toBe(type);
    expect(res.headers['content-disposition']).toBe('attachment');
    expect(res.headers['content-security-policy']).toContain('sandbox');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});
