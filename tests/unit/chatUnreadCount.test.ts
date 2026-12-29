import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn());
vi.mock('@/db/pool.js', () => ({ pool: { query, connect: vi.fn() } }));
vi.mock('@/modules/s3/s3.service.js');
vi.mock('@/modules/notifications/notification.service.js');
vi.mock('@/socket/index.js');
vi.mock('@/socket/presenceManager.js');

import { ChatController } from '@/modules/chat/chat.controller.js';
import { countUnreadForUser } from '@/modules/chat/chat.repository.js';
import { chatService } from '@/modules/chat/chat.service.js';

const USER_ID = '22222222-2222-4222-8222-222222222222';
const DOCTOR_ID = '33333333-3333-4333-8333-333333333333';

beforeEach(() => {
  vi.restoreAllMocks();
  query.mockReset();
});

describe('countUnreadForUser', () => {
  it('counts the waiting messages in one query, with the same rules as the conversation list', async () => {
    query.mockResolvedValue({ rows: [{ count: 7 }] });
    expect(await countUnreadForUser([USER_ID, DOCTOR_ID], USER_ID)).toBe(7);

    const [sql, values] = query.mock.calls[0] as [string, unknown[]];
    expect(values).toEqual([[USER_ID, DOCTOR_ID], USER_ID]);
    expect(sql).toContain('COUNT(*)');
    // Messages from the others, not read, not deleted, not deleted by the viewer.
    expect(sql).toContain('unread_m.sender_id != ALL($1::uuid[])');
    expect(sql).toContain("unread_m.status != 'READ'");
    expect(sql).toContain('unread_m.is_deleted IS NOT TRUE');
    expect(sql).toContain('del.user_id = $2::uuid');
    // Only conversations the user takes part in.
    expect(sql).toContain('c.doctor_id = ANY($1::uuid[])');
  });

  it('answers 0 when there is nothing', async () => {
    query.mockResolvedValue({ rows: [] });
    expect(await countUnreadForUser([USER_ID], USER_ID)).toBe(0);
  });
});

describe('GET /chat/unread-count', () => {
  it("answers with the signed-in user's count", async () => {
    const count = vi.spyOn(chatService, 'getUnreadCount').mockResolvedValue(4);
    const json = vi.fn();
    const res = { status: vi.fn().mockReturnValue({ json }) } as unknown as Response;
    const req = { user: { id: USER_ID, role: 'doctor' } } as unknown as Request;

    await new ChatController().getUnreadCount(req, res, vi.fn());

    expect(count).toHaveBeenCalledWith(USER_ID, 'doctor');
    expect(json).toHaveBeenCalledWith({ success: true, data: { count: 4 } });
  });

  it('passes a failure on to the error handler', async () => {
    vi.spyOn(chatService, 'getUnreadCount').mockRejectedValue(new Error('db down'));
    const next = vi.fn();
    const req = { user: { id: USER_ID, role: 'doctor' } } as unknown as Request;
    await new ChatController().getUnreadCount(req, {} as Response, next);
    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });
});
