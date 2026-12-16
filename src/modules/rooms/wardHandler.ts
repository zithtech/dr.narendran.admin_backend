import type { Request, RequestHandler, Response } from 'express';

import { handleControllerError } from '@/shared/controllers/index.js';

import { getWardScope, wardDatabaseError, type WardScope } from './wardAccess.js';

/** Runs a rooms / beds / bookings action in the signed-in user's scope and reports errors clearly. */
export function wardHandler(
  fallbackMessage: string,
  action: (scope: WardScope, req: Request, res: Response) => Promise<void>,
): RequestHandler {
  return async (req, res) => {
    try {
      await action(await getWardScope(req), req, res);
    } catch (err: unknown) {
      handleControllerError(res, wardDatabaseError(err), fallbackMessage);
    }
  };
}
