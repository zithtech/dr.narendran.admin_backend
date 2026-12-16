import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/modules/chat/chat.repository.js');
vi.mock('@/modules/s3/s3.service.js');
vi.mock('@/modules/notifications/notification.service.js');
vi.mock('@/socket/index.js');
vi.mock('@/socket/presenceManager.js');

import { parseDeleteType } from '@/modules/chat/chat.controller.js';
import * as chatRepo from '@/modules/chat/chat.repository.js';
import { chatService } from '@/modules/chat/chat.service.js';
import { s3Service } from '@/modules/s3/s3.service.js';
import { getIO } from '@/socket/index.js';

const CONV = 'c1';
const ME = 'me';
const THEM = 'them';
const emit = vi.fn();
const to = vi.fn(() => ({ emit }));

const message = (sender: string, extra = {}) =>
  ({ id: 'm1', conversation_id: CONV, sender_id: sender, message: 'hello', ...extra }) as never;

beforeEach(() => {
  vi.resetAllMocks();
  to.mockReturnValue({ emit });
  vi.mocked(getIO).mockReturnValue({ to } as never);
  vi.spyOn(chatService, 'authorizeConversation').mockResolvedValue({
    conversation: {},
    senderType: 'PATIENT',
  } as never);
  vi.spyOn(chatService, 'resolveUserIdentity').mockResolvedValue({ patientIds: [ME] } as never);
  vi.spyOn(chatService, 'getRecipientUserId').mockResolvedValue(THEM);
  vi.mocked(chatRepo.deleteMessage).mockResolvedValue(message(ME, { is_deleted: true }));
});

describe('deleting a chat message', () => {
  it('for me: hides it from this user and tells only their own sessions', async () => {
    vi.mocked(chatRepo.findMessageById).mockResolvedValue(message(THEM));
    await chatService.deleteMessage(CONV, 'm1', ME, 'admin', 'FOR_ME');
    expect(chatRepo.deleteMessageForUser).toHaveBeenCalledWith('m1', ME);
    expect(chatRepo.deleteMessage).not.toHaveBeenCalled();
    expect(to).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      'chat:message:deleted',
      expect.objectContaining({ messageId: 'm1', deleteForEveryone: false }),
    );
  });

  it('for everyone: replaces it, removes its file and tells both sides', async () => {
    vi.mocked(chatRepo.findMessageById).mockResolvedValue(message(ME, { storage_key: 'chat/a.png' }));
    await chatService.deleteMessage(CONV, 'm1', ME, 'admin');
    expect(chatRepo.deleteMessage).toHaveBeenCalledWith('m1', CONV);
    expect(chatRepo.deleteMessageForUser).not.toHaveBeenCalled();
    expect(s3Service.deleteFile).toHaveBeenCalledWith('chat/a.png');
    expect(emit).toHaveBeenCalledWith(
      'chat:message:deleted',
      expect.objectContaining({ deleteForEveryone: true }),
    );
  });

  it("does not let the patient side delete someone else's message for everyone", async () => {
    vi.mocked(chatRepo.findMessageById).mockResolvedValue(message(THEM));
    await expect(chatService.deleteMessage(CONV, 'm1', ME, 'admin')).rejects.toThrow(/not authorized/);
    expect(chatRepo.deleteMessage).not.toHaveBeenCalled();
  });

  it('does not touch a message of another conversation', async () => {
    vi.mocked(chatRepo.findMessageById).mockResolvedValue(message(ME, { conversation_id: 'c2' }));
    await expect(chatService.deleteMessage(CONV, 'm1', ME, 'admin', 'FOR_ME')).rejects.toThrow(/not found/);
    expect(chatRepo.deleteMessageForUser).not.toHaveBeenCalled();
  });

  it('understands both ways the apps ask for "for me"', () => {
    expect(parseDeleteType({ deleteType: 'FOR_ME' })).toBe('FOR_ME');
    expect(parseDeleteType({ deleteForEveryone: 'false' })).toBe('FOR_ME');
    expect(parseDeleteType({ deleteForEveryone: false })).toBe('FOR_ME');
    expect(parseDeleteType({ deleteForEveryone: 'true' })).toBe('FOR_EVERYONE');
    expect(parseDeleteType(undefined)).toBe('FOR_EVERYONE');
  });
});
