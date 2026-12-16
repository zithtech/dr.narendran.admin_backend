import type { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/modules/chat/chat.repository.js');
vi.mock('@/modules/s3/s3.service.js');
vi.mock('@/modules/notifications/notification.service.js');
vi.mock('@/socket/index.js');
vi.mock('@/socket/presenceManager.js');

import { ChatController, parseMessagesQuery } from '@/modules/chat/chat.controller.js';
import * as chatRepo from '@/modules/chat/chat.repository.js';
import { chatService } from '@/modules/chat/chat.service.js';

const CONVERSATION_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const CURSOR = '33333333-3333-4333-8333-333333333333';

const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `m${i + 1}`,
    conversation_id: CONVERSATION_ID,
    sender_id: USER_ID,
    sender_type: 'DOCTOR',
    message_type: 'TEXT',
    message: `message ${i + 1}`,
  })) as never;

async function request(query: Record<string, string>) {
  const json = vi.fn();
  const res = { status: vi.fn().mockReturnValue({ json }) } as unknown as Response;
  const next = vi.fn() as unknown as NextFunction;
  const req = {
    user: { id: USER_ID, role: 'doctor' },
    params: { conversationId: CONVERSATION_ID },
    query,
  } as unknown as Request;
  await new ChatController().getMessages(req, res, next);
  return { body: json.mock.calls[0]?.[0], next };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(chatService, 'authorizeConversation').mockResolvedValue({} as never);
  vi.spyOn(chatService as any, 'resolveUserIdentity').mockResolvedValue({});
});

describe('paging of the chat history', () => {
  it('returns the newest messages of a longer history, with the next cursor', async () => {
    vi.mocked(chatRepo.getMessagesByConversation).mockResolvedValue(history(4));
    const { body } = await request({ limit: '3', before: CURSOR });
    expect(chatRepo.getMessagesByConversation).toHaveBeenCalledWith(CONVERSATION_ID, 4, CURSOR, USER_ID);
    expect(body.data.map((m: { id: string }) => m.id)).toEqual(['m2', 'm3', 'm4']);
    expect(body.pagination).toEqual({ limit: 3, has_more: true, next_cursor: 'm2' });
  });

  it('says when there is nothing older', async () => {
    vi.mocked(chatRepo.getMessagesByConversation).mockResolvedValue(history(3));
    const { body } = await request({ limit: '3' });
    expect(body.data).toHaveLength(3);
    expect(body.pagination).toEqual({ limit: 3, has_more: false, next_cursor: null });
  });

  it('limits the page size and rejects bad paging values', async () => {
    expect(parseMessagesQuery({}).limit).toBe(30);
    expect(parseMessagesQuery({ limit: '50' }).limit).toBe(50);
    expect(parseMessagesQuery({ limit: '100000' }).limit).toBe(100);
    for (const query of [{ limit: 'abc' }, { limit: '0' }, { before: 'not-an-id' }]) {
      const { body, next } = await request(query as Record<string, string>);
      expect(body).toBeUndefined();
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    }
    expect(chatRepo.getMessagesByConversation).not.toHaveBeenCalled();
  });
});
