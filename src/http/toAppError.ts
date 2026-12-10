import { ZodError } from 'zod';

import { mapDatabaseError } from '@/db/errors.js';
import {
  type AppError,
  isAppError,
  OperationFailedError,
  ValidationError,
} from '@/http/errors.js';

/**
 * Turns anything caught in a controller into an error that is safe to throw at
 * the central error handler:
 *
 *   catch (err) {
 *     throw toAppError(err, 'Failed to fetch orders');
 *   }
 *
 * An AppError keeps its own status and message, because someone wrote them for
 * the client. Anything else (SQL, network, a bug) is sent as `clientMessage`
 * only. NEVER put `err.message` in a response or in `clientMessage`: it can
 * name tables, hosts and file paths.
 */
export function toAppError(error: unknown, clientMessage: string): AppError {
  if (isAppError(error)) return error;

  if (error instanceof ZodError) {
    return new ValidationError(
      error.issues[0]?.message ?? 'That request was not valid.',
      {
        details: {
          issues: error.issues.map(issue => ({
            path: issue.path.join('.'),
            message: issue.message,
            code: issue.code,
          })),
        },
        cause: error,
      },
    );
  }

  /* Known Postgres failures (duplicate, bad id, timeout) have safe wording. */
  if (error instanceof Error) {
    const mapped = mapDatabaseError(error);
    if (isAppError(mapped)) return mapped;
  }

  return new OperationFailedError(clientMessage, { cause: error });
}

/**
 * The message to send for `error` where there is no HTTP error handler, i.e.
 * over a socket. The caller must log `error` itself.
 */
export function toClientMessage(error: unknown, fallback: string): string {
  return isAppError(error) && error.expose ? error.message : fallback;
}
