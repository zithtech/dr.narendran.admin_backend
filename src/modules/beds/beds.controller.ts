import { idSchema } from '@/modules/rooms/rooms.schema.js';
import { wardHandler } from '@/modules/rooms/wardHandler.js';
import { sendCreated, sendSuccess } from '@/shared/controllers/index.js';
import { sendPagedList, wantsPagedList } from '@/shared/index.js';

import { bedFilterSchema, bedSchema } from './beds.schema.js';
import { bedsService } from './beds.service.js';

export const bedsController = {
  getAll: wardHandler('Failed to fetch beds', async (scope, req, res) => {
    if (wantsPagedList(req)) {
      await sendPagedList(req, res, bedsService.listSpec(scope));
      return;
    }
    sendSuccess(res, await bedsService.listBeds(scope, bedFilterSchema.parse(req.query)));
  }),

  getById: wardHandler('Failed to fetch bed', async (scope, req, res) => {
    sendSuccess(res, await bedsService.getBed(scope, idSchema.parse(req.params['id'])));
  }),

  create: wardHandler('Failed to create bed', async (scope, req, res) => {
    sendCreated(res, await bedsService.createBed(scope, bedSchema.parse(req.body)));
  }),

  update: wardHandler('Failed to update bed', async (scope, req, res) => {
    const id = idSchema.parse(req.params['id']);
    sendSuccess(res, await bedsService.updateBed(scope, id, bedSchema.parse(req.body)));
  }),

  delete: wardHandler('Failed to delete bed', async (scope, req, res) => {
    const id = idSchema.parse(req.params['id']);
    await bedsService.deleteBed(scope, id);
    sendSuccess(res, { status: 'success', message: 'Bed deleted successfully', id });
  }),
};
