import {Router} from 'express';

import {requireAuth} from '@/http/middleware/authenticate.js';
import {handler} from '@/http/middleware/validate.js';

import * as controller from './table_preferences.controller.js';
import {
  tableKeyParamsSchema,
  tablePreferencesSchema,
} from './table_preferences.schema.js';

export const tablePreferencesRouter: Router = Router();

tablePreferencesRouter.use(requireAuth, controller.requireAdminAppUser);

tablePreferencesRouter.get(
  '/:tableKey',
  ...handler({params: tableKeyParamsSchema}, controller.getTablePreferences),
);

tablePreferencesRouter.put(
  '/:tableKey',
  ...handler(
    {params: tableKeyParamsSchema, body: tablePreferencesSchema},
    controller.saveTablePreferences,
  ),
);

tablePreferencesRouter.delete(
  '/:tableKey',
  ...handler({params: tableKeyParamsSchema}, controller.resetTablePreferences),
);
