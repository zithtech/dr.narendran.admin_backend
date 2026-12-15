import { randomUUID } from 'node:crypto';

import { ValidationError } from '@/http/errors.js';

export const MAX_ATTACHMENT_SIZE = 15 * 1024 * 1024; // 15 MB

/** File types the API can recognise from content. SVG is deliberately absent: it can carry scripts. */
export type FileType =
  | 'pdf' | 'jpg' | 'png' | 'webp' | 'gif'
  | 'doc' | 'docx' | 'xls' | 'xlsx' | 'csv' | 'txt'
  | 'webm' | 'ogg' | 'mp3' | 'wav' | 'm4a' | 'aac';

type MessageType = 'IMAGE' | 'PDF' | 'DOCUMENT' | 'SPREADSHEET' | 'VOICE';

const FILE_TYPES: Record<FileType, { mimeType: string; messageType: MessageType; aliases?: string[] }> = {
  pdf: { mimeType: 'application/pdf', messageType: 'PDF' },
  jpg: { mimeType: 'image/jpeg', messageType: 'IMAGE', aliases: ['jpeg'] },
  png: { mimeType: 'image/png', messageType: 'IMAGE' },
  webp: { mimeType: 'image/webp', messageType: 'IMAGE' },
  gif: { mimeType: 'image/gif', messageType: 'IMAGE' },
  doc: { mimeType: 'application/msword', messageType: 'DOCUMENT' },
  docx: {
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    messageType: 'DOCUMENT',
  },
  xls: { mimeType: 'application/vnd.ms-excel', messageType: 'SPREADSHEET' },
  xlsx: {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    messageType: 'SPREADSHEET',
  },
  csv: { mimeType: 'text/csv', messageType: 'SPREADSHEET' },
  txt: { mimeType: 'text/plain', messageType: 'DOCUMENT' },
  webm: { mimeType: 'audio/webm', messageType: 'VOICE' },
  ogg: { mimeType: 'audio/ogg', messageType: 'VOICE' },
  mp3: { mimeType: 'audio/mpeg', messageType: 'VOICE' },
  wav: { mimeType: 'audio/wav', messageType: 'VOICE' },
  m4a: { mimeType: 'audio/mp4', messageType: 'VOICE', aliases: ['mp4'] },
  aac: { mimeType: 'audio/aac', messageType: 'VOICE' },
};

export const IMAGE_FILE_TYPES: FileType[] = ['jpg', 'png', 'webp', 'gif'];
export const LAB_REPORT_FILE_TYPES: FileType[] = ['pdf', 'jpg', 'png'];
export const MEDICAL_RECORD_FILE_TYPES: FileType[] = ['pdf', 'jpg', 'png', 'webp'];
export const STAFF_DOCUMENT_FILE_TYPES: FileType[] = ['pdf', 'jpg', 'png', 'doc', 'docx'];
export const PATIENT_DOCUMENT_FILE_TYPES: FileType[] = ['pdf', 'jpg', 'png', 'webp', 'doc', 'docx'];
export const CHAT_FILE_TYPES: FileType[] = ['jpg', 'png', 'webp', 'gif', 'pdf', 'docx', 'txt'];
/** The admin chat also takes spreadsheets, legacy Word files and voice notes. */
export const ADMIN_CHAT_FILE_TYPES = Object.keys(FILE_TYPES) as FileType[];

export interface ValidatedFileContent {
  /** Detected from the content, never the client's claim. */
  mimeType: string;
  messageType: MessageType;
  extension: FileType;
  /** The original name, with the detected extension added when the name has a different one. */
  fileName: string;
}

function fileExtension(fileName: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(fileName.trim());
  return match?.[1]?.toLowerCase() ?? '';
}

/** The safe Content-Type for a stored file's name, or null when the extension is not one we accept. */
export function mimeTypeFromFileName(fileName: string): string | null {
  const ext = fileExtension(fileName);
  for (const [type, info] of Object.entries(FILE_TYPES)) {
    if (type === ext || info.aliases?.includes(ext)) return info.mimeType;
  }
  return null;
}

/**
 * Identifies a file from its leading bytes. The name and declared type are only
 * used to tell apart formats that share a signature (DOCX/XLSX are both ZIP,
 * DOC/XLS are both OLE) and for plain text, which has none.
 */
export function detectFileType(
  buffer: Buffer,
  fileName = '',
  declaredMimeType = '',
): FileType | null {
  const ext = fileExtension(fileName);
  const mime = declaredMimeType.toLowerCase();
  const ascii = (start: number, end: number) => buffer.subarray(start, end).toString('latin1');
  const startsWith = (...bytes: number[]) =>
    buffer.length >= bytes.length && bytes.every((byte, i) => buffer[i] === byte);

  if (startsWith(0xff, 0xd8, 0xff)) return 'jpg';
  if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'png';
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'wav';
  // Some PDF writers put a BOM or whitespace before the header.
  if (ascii(0, 1024).includes('%PDF-')) return 'pdf';

  if (startsWith(0x50, 0x4b, 0x03, 0x04)) {
    if (ext === 'docx' || mime.includes('wordprocessingml.document')) return 'docx';
    if (ext === 'xlsx' || mime.includes('spreadsheetml.sheet')) return 'xlsx';
    return null;
  }
  if (startsWith(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) {
    if (ext === 'doc' || mime === 'application/msword') return 'doc';
    if (ext === 'xls' || mime === 'application/vnd.ms-excel') return 'xls';
    return null;
  }

  if (ascii(0, 4) === 'OggS') return 'ogg';
  if (ascii(0, 3) === 'ID3') return 'mp3';
  // WebM and MP4 also hold video, so these need the client to call them audio.
  const isAudio = mime.startsWith('audio/');
  if (startsWith(0x1a, 0x45, 0xdf, 0xa3)) return isAudio || ext === 'webm' ? 'webm' : null;
  if (ascii(4, 8) === 'ftyp') return isAudio || ext === 'm4a' || ext === 'aac' ? 'm4a' : null;
  if (buffer.length >= 2 && buffer[0] === 0xff) {
    const second = buffer[1]!;
    if ((second & 0xf6) === 0xf0) return 'aac'; // ADTS: layer bits are 00
    if ((second & 0xe0) === 0xe0) return 'mp3';
  }

  if (buffer.length > 0 && !buffer.includes(0x00)) {
    if (ext === 'csv' || mime === 'text/csv') return 'csv';
    if (ext === 'txt' || mime === 'text/plain') return 'txt';
  }
  return null;
}

/**
 * Validates file buffer against known binary signatures (magic bytes)
 * to prevent extension or MIME spoofing.
 */
export function validateFileContent(
  buffer: Buffer,
  declaredFileName: string,
  declaredMimeType?: string,
  options: { allowed?: FileType[]; maxBytes?: number } = {},
): ValidatedFileContent {
  const { allowed = CHAT_FILE_TYPES, maxBytes = MAX_ATTACHMENT_SIZE } = options;

  if (!buffer || buffer.length === 0) {
    throw new ValidationError('File buffer is empty.');
  }

  if (buffer.length > maxBytes) {
    throw new ValidationError(`File size exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MB limit.`);
  }

  const name = (declaredFileName || '').trim() || 'file';
  const extension = detectFileType(buffer, name, declaredMimeType);
  if (!extension || !allowed.includes(extension)) {
    throw new ValidationError(
      `Invalid file content. Allowed formats: ${allowed.map(type => type.toUpperCase()).join(', ')}.`,
    );
  }

  const { mimeType, messageType } = FILE_TYPES[extension];
  return {
    mimeType,
    messageType,
    extension,
    fileName: mimeTypeFromFileName(name) === mimeType ? name : `${name}.${extension}`,
  };
}

/**
 * For presigned uploads, where the file goes straight to S3 and its content
 * cannot be checked here: only photo types may be requested. Returns the
 * extension to store under, so the key never carries a client-chosen one.
 */
export function imageExtensionForUpload(contentType: string): string {
  const match = /^image\/(jpe?g|png|webp|gif|hei[cf])$/i.exec(contentType.trim());
  if (!match?.[1]) {
    throw new ValidationError('Only JPG, PNG, WEBP, GIF and HEIC photos can be uploaded.');
  }
  const ext = match[1].toLowerCase();
  return ext === 'jpeg' ? 'jpg' : ext;
}

/**
 * Sanitizes original filename and generates a safe S3 object key with random prefix
 * to prevent directory traversal and key collisions.
 */
export function generateSafeStorageKey(
  conversationId: string,
  originalFileName: string,
): string {
  const sanitizedConversationId = conversationId.replace(/[^a-zA-Z0-9-]/g, '');
  const baseName = originalFileName.replace(/^.*[\\/]/, '');
  const sanitizedName = baseName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
  const randomSuffix = randomUUID().slice(0, 8);
  return `chat/${sanitizedConversationId}/${Date.now()}_${randomSuffix}_${sanitizedName}`;
}

