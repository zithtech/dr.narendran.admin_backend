import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { ConflictError, NotFoundError, OperationFailedError } from '@/http/errors.js';
import { errorHandler } from '@/http/middleware/errorHandler.js';
import { toAppError, toClientMessage } from '@/http/toAppError.js';

/** What node-postgres throws for a query against a missing table. */
function missingTableError() {
  return Object.assign(new Error('relation "secret_patient_notes" does not exist'), {
    code: '42P01',
    severity: 'ERROR',
    file: '/var/lib/postgres/parse_relation.c',
  });
}

function handle(error: unknown) {
  const res = { headersSent: false, status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  const req = {
    method: 'GET',
    originalUrl: '/api/orders?token=abc123',
    headers: { 'x-request-id': 'req-1' },
  };
  errorHandler(
    error,
    req as unknown as Request,
    res as unknown as Response,
    vi.fn(),
  );
  return {
    status: res.status.mock.calls[0]?.[0] as number,
    body: res.json.mock.calls[0]?.[0] as Record<string, unknown>,
  };
}

describe('internal errors never reach the client', () => {
  let logged: unknown[][];

  beforeEach(() => {
    logged = [];
    vi.spyOn(console, 'error').mockImplementation((...args) => void logged.push(args));
    vi.spyOn(console, 'warn').mockImplementation((...args) => void logged.push(args));
  });
  afterEach(() => vi.restoreAllMocks());

  it('sends only the public message and logs the real error', () => {
    const cause = missingTableError();
    const { status, body } = handle(toAppError(cause, 'Failed to fetch orders'));

    expect(status).toBe(500);
    expect(body).toEqual({
      error: 'Failed to fetch orders',
      message: 'Failed to fetch orders',
      code: 'INTERNAL_ERROR',
      requestId: 'req-1',
    });
    const [line, error] = logged[0] as [string, Error];
    expect(line).toContain('GET /api/orders [req-1]');
    expect(line).not.toContain('abc123');
    expect(error.cause).toBe(cause);
  });

  it('sends no message or stack for an error nobody wrapped', () => {
    const { status, body } = handle(missingTableError());

    expect(status).toBe(500);
    expect(body).not.toHaveProperty('details');
    expect(JSON.stringify(body)).not.toMatch(/secret_patient_notes|postgres|stack/);
  });

  it('keeps the status, message and details of an AppError', () => {
    const original = new ConflictError('That slot is taken.', { details: { nearestSlots: ['10:00'] } });
    expect(toAppError(original, 'Failed to book')).toBe(original);

    const { status, body } = handle(original);
    expect(status).toBe(409);
    expect(body).toMatchObject({
      error: 'That slot is taken.',
      message: 'That slot is taken.',
      details: { nearestSlots: ['10:00'] },
    });
  });

  it('turns a validation failure into a 400 with the first issue', () => {
    const parsed = z.object({ name: z.string({ message: 'Name is required' }) }).safeParse({});
    const { status, body } = handle(toAppError(parsed.error, 'Failed to save'));

    expect(status).toBe(400);
    expect(body['error']).toBe('Name is required');
  });

  it('gives known database failures safe wording', () => {
    const duplicate = Object.assign(new Error('duplicate key value violates "users_email_key"'), {
      code: '23505',
      severity: 'ERROR',
    });
    const { status, body } = handle(toAppError(duplicate, 'Failed to save'));

    expect(status).toBe(409);
    expect(JSON.stringify(body)).not.toContain('users_email_key');
  });

  it('handles a thrown value that is not an Error', () => {
    expect(toAppError('boom', 'Failed to save')).toBeInstanceOf(OperationFailedError);
  });

  it('applies the same rule to socket messages', () => {
    expect(toClientMessage(missingTableError(), 'Join failed')).toBe('Join failed');
    expect(toClientMessage(new NotFoundError('Conversation'), 'Join failed')).toBe('Conversation not found.');
  });
});
