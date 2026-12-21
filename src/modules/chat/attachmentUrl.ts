import { logger } from '@/lib/logger.js';
import { normalizeStorageKey } from '@/modules/s3/fileAccess.js';
import { s3Service } from '@/modules/s3/s3.service.js';
import { storageKeyFromUrl } from '@/modules/s3/signStoredUrl.js';

interface AttachmentRef {
  id?: string | undefined;
  conversation_id: string;
  storage_key?: string | null | undefined;
  attachment_url?: string | null | undefined;
}

/** Every route that streams through the image proxy. */
const PROXY_URL = /\/api\/(?:proxy\/image|patients\/proxy-image|profile\/media-proxy)\?(.*)$/i;

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * The storage key of a message's file, or null when it has none of ours.
 *
 * Older messages, and ones sent by the mobile app with a ready-made link, have no
 * storage_key, only a URL: often one of our image proxy, which does not serve
 * chat files. The key is then read from that URL. The URL was chosen by the
 * sender, so the key counts only inside the folder of this very conversation:
 * otherwise a message could be used to get a signed link to any medical file.
 */
export function attachmentKeyOf(message: AttachmentRef): string | null {
  if (message.storage_key) return safeDecode(message.storage_key);
  const url = message.attachment_url?.trim();
  if (!url) return null;

  const params = new URLSearchParams(PROXY_URL.exec(url)?.[1]);
  const reference = params.get('key') ?? params.get('url') ?? url;
  const raw = storageKeyFromUrl(reference) ?? '';
  if (raw.split(/[\\/]/).includes('..')) return null;
  const key = normalizeStorageKey(raw);
  const [folder, conversation, file] = key.replace(/^uploads\//i, '').split('/');
  const ownFolder =
    /^chats?$/i.test(folder ?? '') &&
    conversation?.toLowerCase() === message.conversation_id.toLowerCase() &&
    Boolean(file);
  return ownFolder ? key : null;
}

/**
 * The link to give a participant for a message's file: a fresh signed one, valid
 * up to 15 minutes and for this file only. Call it only after
 * authorizeConversation. A URL that is not one of our chat files is unchanged.
 */
export async function signAttachmentUrl(message: AttachmentRef): Promise<string | null> {
  const saved = message.attachment_url ?? null;
  const key = attachmentKeyOf(message);
  if (!key) return saved;
  try {
    return await s3Service.getReadUrl(key);
  } catch (err) {
    logger.warn({ err, messageId: message.id }, '[Chat] Failed to sign attachment URL');
    return saved;
  }
}
