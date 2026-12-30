import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const service = vi.hoisted(() => ({
  updateTicketProperties: vi.fn(),
  assignTicket: vi.fn(),
  addAdminReply: vi.fn(),
  addInternalNote: vi.fn(),
  getAdminTicketDetails: vi.fn(),
  getAdminTickets: vi.fn(),
  getAdminMetrics: vi.fn(),
}));
vi.mock('@/modules/support/support.service.js', () => ({ supportService: service }));

import {
  addAdminReply,
  addInternalNote,
  assignTicket,
  updateTicketProperties,
} from '@/modules/support/support.controller.js';

const id = '3f2b6c1e-8a4d-4f7a-9b2c-1d5e6f7a8b9c';
const ticket = { id, ticket_number: 'TKT-1013', status: 'RESOLVED' };
const message = { id: 'm1', ticket_id: id, message: 'Solved' };
const details = { ticket, messages: [message], auditLogs: [] };
const queueView = { with: 'queue', userType: 'PATIENT', status: 'OPEN', page: '1', limit: '25' };
const request = (query: Record<string, string>, body: object) =>
  ({ query, params: { id }, body, user: { id: 'admin', email: 'admin@clinic.com' } }) as unknown as Request;
function respond() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}
const answer = (res: ReturnType<typeof respond>) => res.json.mock.calls[0]?.[0] as Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  service.updateTicketProperties.mockResolvedValue(ticket);
  service.assignTicket.mockResolvedValue(ticket);
  service.addAdminReply.mockResolvedValue(message);
  service.addInternalNote.mockResolvedValue(message);
  service.getAdminTicketDetails.mockResolvedValue(details);
  service.getAdminTickets.mockImplementation((f: { limit?: number }) =>
    Promise.resolve({ tickets: f.limit === 1 ? [ticket] : [], total: f.limit === 1 ? 4 : 0 }),
  );
  service.getAdminMetrics.mockResolvedValue({ totalOpenTickets: 3 });
});

describe('Support: a change from the queue', () => {
  it('answers as before when the queue view is not asked for', async () => {
    const res = respond();
    await updateTicketProperties(request({}, { status: 'RESOLVED' }), res as unknown as Response);
    expect(answer(res)).toEqual(ticket);
    expect(service.getAdminTicketDetails).not.toHaveBeenCalled();
    expect(service.getAdminTickets).not.toHaveBeenCalled();
  });

  it('adds the ticket, the queue page for its filters and the figures', async () => {
    const res = respond();
    await updateTicketProperties(request(queueView, { status: 'RESOLVED' }), res as unknown as Response);
    expect(answer(res)).toMatchObject({
      ...ticket,
      queue: { details, page: { tickets: [], total: 0 }, metrics: { totalOpenTickets: 3 }, total: 4 },
    });
    // The page for the queue's own filters; the total for every ticket of its audience.
    expect(service.getAdminTickets).toHaveBeenCalledWith(
      expect.objectContaining({ userType: 'PATIENT', status: 'OPEN', page: 1, limit: 25 }),
    );
    expect(service.getAdminTickets).toHaveBeenCalledWith({ userType: 'PATIENT', page: 1, limit: 1 });
    expect(service.getAdminMetrics).toHaveBeenCalledWith('PATIENT');
  });

  it('a reply, a note and an assignment add the queue too', async () => {
    const reply = respond();
    await addAdminReply(request(queueView, { message: 'Solved' }), reply as unknown as Response);
    expect(reply.status).toHaveBeenCalledWith(201);
    expect(answer(reply)).toMatchObject({ ...message, queue: { details } });

    const note = respond();
    await addInternalNote(request(queueView, { note: 'Call back' }), note as unknown as Response);
    expect(answer(note)).toMatchObject({ ...message, queue: { details } });

    const assigned = respond();
    await assignTicket(request(queueView, { agentId: null }), assigned as unknown as Response);
    expect(answer(assigned)).toMatchObject({ ...ticket, queue: { details } });
  });

  it('leaves out what cannot be read, and the change still succeeds', async () => {
    service.getAdminTicketDetails.mockRejectedValue(new Error('db down'));
    service.getAdminMetrics.mockRejectedValue(new Error('db down'));
    const res = respond();
    await addAdminReply(request(queueView, { message: 'Solved' }), res as unknown as Response);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(answer(res)).toMatchObject({ queue: { details: null, metrics: null, total: 4 } });
  });
});
