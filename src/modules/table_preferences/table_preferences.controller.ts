import type {Request, RequestHandler, Response} from 'express';

import {ForbiddenError, UnauthorizedError} from '@/http/errors.js';
import type {ValidatedData} from '@/http/middleware/validate.js';

import * as tablePreferencesRepository from './table_preferences.repository.js';
import type {
  tableKeyParamsSchema,
  tablePreferencesSchema,
} from './table_preferences.schema.js';

type TableKeyInput = ValidatedData<{params: typeof tableKeyParamsSchema}>;
type SaveInput = ValidatedData<{
  params: typeof tableKeyParamsSchema;
  body: typeof tablePreferencesSchema;
}>;

/* The owner is always the logged-in user, never something the client sends, so
   nobody can read or change another user's settings. */
function currentUserId(req: Request): string {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required.');
  }
  return req.user.id;
}

/** Only people who work in the admin app have these tables. */
export const requireAdminAppUser: RequestHandler = (req, _res, next) => {
  const role = req.user?.role;
  next(
    role === 'patient' || role === 'client_portal'
      ? new ForbiddenError()
      : undefined,
  );
};

/** `prefs` is null when the user never changed this table. */
export async function getTablePreferences(
  input: TableKeyInput,
  req: Request,
  res: Response,
): Promise<void> {
  const prefs = await tablePreferencesRepository.find(
    currentUserId(req),
    input.params.tableKey,
  );
  res.status(200).json({prefs});
}

export async function saveTablePreferences(
  input: SaveInput,
  req: Request,
  res: Response,
): Promise<void> {
  await tablePreferencesRepository.save(
    currentUserId(req),
    input.params.tableKey,
    input.body,
  );
  res.status(200).json({prefs: input.body});
}

export async function resetTablePreferences(
  input: TableKeyInput,
  req: Request,
  res: Response,
): Promise<void> {
  await tablePreferencesRepository.remove(
    currentUserId(req),
    input.params.tableKey,
  );
  res.status(204).end();
}
