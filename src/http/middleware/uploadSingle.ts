import type { RequestHandler } from 'express';
import multer from 'multer';

import { ValidationError } from '@/http/errors.js';
import { type FileType, validateFileContent } from '@/modules/chat/fileValidation.js';

/** Formats a browser can run as a page. Refused by name or declared type, before the body is read. */
const ACTIVE_CONTENT = /svg|html|xml$|javascript/i;
const ACTIVE_EXTENSION = /\.(svgz?|x?html?|xml|m?js)$/i;

interface UploadOptions {
  allowed: FileType[];
  maxBytes: number;
  /** Read the filename as UTF-8, which is what browsers send. Multer's default is Latin-1. */
  utf8FileName?: boolean;
}

/**
 * The ONLY way a route should accept a multipart file. Use it in place of
 * `multer(...).single(field)`.
 *
 * The client's file type is not trusted: the type is read from the content, and
 * `req.file.mimetype` / `originalname` are replaced with the verified type and
 * a matching extension. Handlers can store those two values as they are.
 */
export function uploadSingle(field: string, options: UploadOptions): RequestHandler {
  const { allowed, maxBytes, utf8FileName } = options;
  const parse = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxBytes, files: 1 },
    ...(utf8FileName ? { defParamCharset: 'utf8' } : {}),
    fileFilter: (_req, file, cb) => {
      if (ACTIVE_CONTENT.test(file.mimetype) || ACTIVE_EXTENSION.test(file.originalname)) {
        cb(
          new ValidationError(
            `This file type is not allowed. Allowed formats: ${allowed.map(type => type.toUpperCase()).join(', ')}.`,
          ),
        );
        return;
      }
      cb(null, true);
    },
  }).single(field);

  return (req, res, next) => {
    parse(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError) {
        next(
          new ValidationError(
            err.code === 'LIMIT_FILE_SIZE'
              ? `File size exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MB limit.`
              : 'Invalid upload. Send one file at a time.',
            { cause: err },
          ),
        );
        return;
      }
      if (err) {
        next(err);
        return;
      }

      try {
        if (req.file) {
          const { buffer, originalname, mimetype } = req.file;
          const checked = validateFileContent(buffer, originalname, mimetype, { allowed, maxBytes });
          req.file.mimetype = checked.mimeType;
          req.file.originalname = checked.fileName;
        }
        next();
      } catch (validationError) {
        next(validationError);
      }
    });
  };
}
