import { idSchema } from '@/modules/rooms/rooms.schema.js';
import { wardHandler } from '@/modules/rooms/wardHandler.js';
import { sendCreated, sendSuccess } from '@/shared/controllers/index.js';
import { sendPagedList, wantsPagedList } from '@/shared/index.js';

import {
  bookingFilterSchema,
  bookingPatientsSchema,
  createBookingSchema,
  updateBookingSchema,
} from './bed_bookings.schema.js';
import { bedBookingsService } from './bed_bookings.service.js';

export const bedBookingsController = {
  getAll: wardHandler('Failed to fetch bed bookings', async (scope, req, res) => {
    if (wantsPagedList(req)) {
      await sendPagedList(req, res, bedBookingsService.listSpec(scope));
      return;
    }
    const filters = bookingFilterSchema.parse(req.query);
    sendSuccess(res, await bedBookingsService.listBookings(scope, filters));
  }),

  getPatients: wardHandler('Failed to fetch patients', async (scope, req, res) => {
    const { branch_id } = bookingPatientsSchema.parse(req.query);
    sendSuccess(res, await bedBookingsService.listPatients(scope, branch_id));
  }),

  getById: wardHandler('Failed to fetch booking', async (scope, req, res) => {
    sendSuccess(res, await bedBookingsService.getBooking(scope, idSchema.parse(req.params['id'])));
  }),

  create: wardHandler('Failed to create booking', async (scope, req, res) => {
    const data = createBookingSchema.parse(req.body);
    sendCreated(res, await bedBookingsService.createBooking(scope, data));
  }),

  update: wardHandler('Failed to update booking', async (scope, req, res) => {
    const id = idSchema.parse(req.params['id']);
    const data = updateBookingSchema.parse(req.body);
    sendSuccess(res, await bedBookingsService.updateBooking(scope, id, data));
  }),

  discharge: wardHandler('Failed to discharge patient', async (scope, req, res) => {
    const id = idSchema.parse(req.params['id']);
    sendSuccess(res, await bedBookingsService.dischargeBooking(scope, id));
  }),

  cancel: wardHandler('Failed to cancel booking', async (scope, req, res) => {
    const id = idSchema.parse(req.params['id']);
    sendSuccess(res, await bedBookingsService.cancelBooking(scope, id));
  }),
};
