import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream';

import type { RequestHandler, Response } from 'express';

import { setFileResponseHeaders } from '@/http/fileResponse.js';
import { logger } from '@/lib/logger.js';
import { cacheControlForKey, isPrivateKey } from '@/modules/s3/fileAccess.js';
import { s3Service } from '@/modules/s3/s3.service.js';
import { storageKeyCandidates } from '@/modules/s3/signStoredUrl.js';

export interface StoredFile {
  key: string;
  stream: Readable;
  contentType: string;
}

/** Opens the S3 object behind a saved URL, path or key. Null when there is none. */
export async function openStoredFile(reference: string): Promise<StoredFile | null> {
  for (const key of storageKeyCandidates(reference)) {
    try {
      return { key, ...(await s3Service.getObjectStream(key)) };
    } catch (err) {
      logger.warn({ key, err }, 'Could not read a file from storage');
    }
  }
  return null;
}

/** The same, read into memory. */
export async function readStoredFile(
  reference: string,
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  const file = await openStoredFile(reference);
  if (!file) return null;
  const chunks: Buffer[] = [];
  for await (const chunk of file.stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return { buffer: Buffer.concat(chunks), mimeType: file.contentType };
}

export function sendStoredFile(res: Response, file: StoredFile): void {
  setFileResponseHeaders(res, file.contentType);
  res.setHeader('Cache-Control', cacheControlForKey(file.key));
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  pipeline(file.stream, res, (err) => {
    if (err) logger.warn({ key: file.key, err }, 'Sending a stored file was interrupted');
  });
}

/**
 * `/uploads/...` URLs are still saved in the database from when files were kept
 * on the server's disk. They are read from S3. There is no login here, so medical
 * files are refused: the API hands out signed S3 links for those.
 */
export const serveUploads: RequestHandler = async (req, res) => {
  if (storageKeyCandidates(req.path).some(isPrivateKey)) {
    res.status(403).json({ error: 'This file needs a signed link.' });
    return;
  }
  const file = await openStoredFile(req.path);
  if (!file) {
    res.status(404).json({ error: 'File not found' });
    return;
  }
  sendStoredFile(res, file);
};
