import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/modules/chat/chat.repository.js');
vi.mock('@/modules/notifications/notification.service.js');
vi.mock('@/socket/index.js');
vi.mock('@/socket/presenceManager.js');

import { ForbiddenError, NotFoundError } from '@/http/errors.js';
import { attachmentKeyOf, signAttachmentUrl } from '@/modules/chat/attachmentUrl.js';
import * as chatRepo from '@/modules/chat/chat.repository.js';
import { chatService } from '@/modules/chat/chat.service.js';
import { s3Service } from '@/modules/s3/s3.service.js';

/**
 * Chat files saved with only a URL (older messages, and ones sent by the mobile
 * app with a ready-made link). The image proxy refuses chat files, so a
 * participant gets a signed link for that one file instead.
 */

const CONVERSATION = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const DOCTOR = '33333333-3333-4333-8333-333333333333';
const IMAGE = `chat/${CONVERSATION}/1_a_photo.png`;
const VOICE = `chat/${CONVERSATION}/1_b_note.webm`;
const S3 = 'https://bucket.s3.ap-south-2.amazonaws.com';
const enc = encodeURIComponent;

const message = (attachment_url: string | null, storage_key: string | null = null) =>
  ({ id: 'm1', conversation_id: CONVERSATION, attachment_url, storage_key }) as never;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(s3Service, 'getReadUrl').mockImplementation((key) => Promise.resolve(`signed:${key}`));
});

describe('attachmentKeyOf', () => {
  it.each([
    ['image, proxy by key', `/api/proxy/image?key=${enc(IMAGE)}`, IMAGE],
    ['voice, proxy by key', `/api/proxy/image?key=${enc(VOICE)}&exp=1&sig=x`, VOICE],
    ['absolute proxy URL with an old token', `https://api.test/api/proxy/image?token=old&key=${enc(IMAGE)}`, IMAGE],
    ['proxy by bucket URL', `/api/proxy/image?url=${enc(`${S3}/${IMAGE}`)}`, IMAGE],
    ['proxy around an expired signed link', `/api/proxy/image?url=${enc(`${S3}/${IMAGE}?X-Amz-Signature=x`)}`, IMAGE],
    ['proxy inside a proxy', `/api/proxy/image?url=${enc(`https://api.test/api/proxy/image?key=${enc(IMAGE)}`)}`, IMAGE],
    ['the other proxy routes', `/api/patients/proxy-image?key=${enc(IMAGE)}`, IMAGE],
    ['a bucket URL', `${S3}/${IMAGE}`, IMAGE],
  ])('reads the key from an old %s', (_what, url, key) => {
    expect(attachmentKeyOf(message(url))).toBe(key);
  });

  it.each([
    ['a file of another conversation', `chat/${OTHER}/1_a.png`],
    ['a medical file', 'lab_reports/p1/t1/report.pdf'],
    ['a prescription', 'prescriptions/d1/presc.pdf'],
    ['a way out of the folder', `chat/${CONVERSATION}/../${OTHER}/a.png`],
    ['a medical file under a chat-like path', `lab_reports/chat/${CONVERSATION}/a.png`],
    ['the folder itself', `chat/${CONVERSATION}/`],
  ])('never signs %s that a sender put in the URL', async (_what, key) => {
    for (const url of [`/api/proxy/image?key=${enc(key)}`, `${S3}/${key}`]) {
      expect(attachmentKeyOf(message(url))).toBeNull();
      await expect(signAttachmentUrl(message(url))).resolves.toBe(url);
    }
    expect(s3Service.getReadUrl).not.toHaveBeenCalled();
  });

  it('leaves other URLs alone, and prefers the stored key', async () => {
    await expect(signAttachmentUrl(message('https://maps.test/?q=1,2'))).resolves.toBe('https://maps.test/?q=1,2');
    await expect(signAttachmentUrl(message(null))).resolves.toBeNull();
    await expect(signAttachmentUrl(message(`${S3}/chat/old.png?X-Amz-Signature=x`, IMAGE))).resolves.toBe(`signed:${IMAGE}`);
  });
});

describe('getAttachmentSignedUrl for a proxy-form attachment', () => {
  const conversation = { id: CONVERSATION, doctor_id: DOCTOR, patient_id: 'p1' };
  const identity = (id: string) =>
    vi.spyOn(chatService, 'resolveUserIdentity').mockResolvedValue({ userAccountId: id, senderType: 'DOCTOR' } as never);
  const link = (user: string, conversationId = CONVERSATION) =>
    chatService.getAttachmentSignedUrl(conversationId, 'm1', user, 'doctor');

  beforeEach(() => {
    vi.mocked(chatRepo.findConversationById).mockResolvedValue(conversation as never);
    vi.mocked(chatRepo.findMessageById).mockResolvedValue(message(`/api/proxy/image?key=${enc(VOICE)}`));
  });

  it('gives a participant a signed link', async () => {
    identity(DOCTOR);
    await expect(link(DOCTOR)).resolves.toMatchObject({ downloadUrl: `signed:${VOICE}` });
  });

  it('refuses anybody else, before the message is even read', async () => {
    identity('stranger');
    await expect(link('stranger')).rejects.toThrow(ForbiddenError);
    expect(chatRepo.findMessageById).not.toHaveBeenCalled();
    expect(s3Service.getReadUrl).not.toHaveBeenCalled();
  });

  it('does not find a message through a conversation it is not in', async () => {
    identity(DOCTOR);
    await expect(link(DOCTOR, OTHER)).rejects.toThrow(NotFoundError);
  });
});
