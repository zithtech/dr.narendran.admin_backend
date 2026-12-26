import { sendCreated, sendSuccess } from '@/shared/controllers/index.js';
import { sendPagedList, wantsPagedList } from '@/shared/index.js';

import { branchFilterSchema, idSchema, roomFilterSchema, roomSchema } from './rooms.schema.js';
import { roomsService } from './rooms.service.js';
import { wardHandler } from './wardHandler.js';

export const roomsController = {
  getAll: wardHandler('Failed to fetch rooms', async (scope, req, res) => {
    if (wantsPagedList(req)) {
      await sendPagedList(req, res, roomsService.listSpec(scope));
      return;
    }
    sendSuccess(res, await roomsService.listRooms(scope, roomFilterSchema.parse(req.query)));
  }),

  getHospitals: wardHandler('Failed to fetch hospitals', async (scope, req, res) => {
    const { with_open_admissions } = branchFilterSchema.parse(req.query);
    sendSuccess(res, await roomsService.listHospitals(scope, with_open_admissions));
  }),

  getBranches: wardHandler('Failed to fetch branches', async (scope, req, res) => {
    const { hospital_id, with_open_admissions } = branchFilterSchema.parse(req.query);
    sendSuccess(res, await roomsService.listBranches(scope, hospital_id, with_open_admissions));
  }),

  getById: wardHandler('Failed to fetch room', async (scope, req, res) => {
    sendSuccess(res, await roomsService.getRoom(scope, idSchema.parse(req.params['id'])));
  }),

  create: wardHandler('Failed to create room', async (scope, req, res) => {
    sendCreated(res, await roomsService.createRoom(scope, roomSchema.parse(req.body)));
  }),

  update: wardHandler('Failed to update room', async (scope, req, res) => {
    const id = idSchema.parse(req.params['id']);
    sendSuccess(res, await roomsService.updateRoom(scope, id, roomSchema.parse(req.body)));
  }),

  delete: wardHandler('Failed to delete room', async (scope, req, res) => {
    const id = idSchema.parse(req.params['id']);
    await roomsService.deleteRoom(scope, id);
    sendSuccess(res, { status: 'success', message: 'Room deleted successfully', id });
  }),
};
