import { idSchema } from '@/modules/rooms/rooms.schema.js';
import { wardHandler } from '@/modules/rooms/wardHandler.js';
import { sendCreated, sendSuccess } from '@/shared/controllers/index.js';

import { wardFilterSchema, wardSchema } from './wards.schema.js';
import { wardsService } from './wards.service.js';

export const wardsController = {
  getAll: wardHandler('Failed to fetch wards', async (scope, req, res) => {
    sendSuccess(res, await wardsService.listWards(scope, wardFilterSchema.parse(req.query)));
  }),

  getById: wardHandler('Failed to fetch ward', async (scope, req, res) => {
    sendSuccess(res, await wardsService.getWard(scope, idSchema.parse(req.params['id'])));
  }),

  create: wardHandler('Failed to create ward', async (scope, req, res) => {
    sendCreated(res, await wardsService.createWard(scope, wardSchema.parse(req.body)));
  }),

  update: wardHandler('Failed to update ward', async (scope, req, res) => {
    const id = idSchema.parse(req.params['id']);
    sendSuccess(res, await wardsService.updateWard(scope, id, wardSchema.parse(req.body)));
  }),

  delete: wardHandler('Failed to delete ward', async (scope, req, res) => {
    const id = idSchema.parse(req.params['id']);
    await wardsService.deleteWard(scope, id);
    sendSuccess(res, {
      status: 'success',
      message: 'Ward deleted successfully',
      id,
    });
  }),
};
