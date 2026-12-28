import { idSchema } from '@/modules/rooms/rooms.schema.js';
import { wardHandler } from '@/modules/rooms/wardHandler.js';
import { sendCreated, sendSuccess } from '@/shared/controllers/index.js';
import { sendPagedList, wantsPagedList } from '@/shared/index.js';

import {
  admitSchema,
  bookingFilterSchema,
  bookingPatientsSchema,
  cancelSchema,
  createBookingInput,
  dischargeRequestSchema,
  dischargeSchema,
  patientsToAdmitSchema,
  transferSchema,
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
    const query = patientsToAdmitSchema.parse(req.query);
    sendSuccess(res, await bedBookingsService.listPatients(scope, query));
  }),

  getDoctors: wardHandler('Failed to fetch doctors', async (scope, req, res) => {
    const { branch_id } = bookingPatientsSchema.parse(req.query);
    sendSuccess(res, await bedBookingsService.listDoctors(scope, branch_id));
  }),

  getNurses: wardHandler('Failed to fetch nurses', async (scope, req, res) => {
    const { branch_id } = bookingPatientsSchema.parse(req.query);
    sendSuccess(res, await bedBookingsService.listNurses(scope, branch_id));
  }),

  getById: wardHandler('Failed to fetch booking', async (scope, req, res) => {
    sendSuccess(res, await bedBookingsService.getBooking(scope, idSchema.parse(req.params['id'])));
  }),

  getHistory: wardHandler('Failed to fetch admission history', async (scope, req, res) => {
    sendSuccess(res, await bedBookingsService.getHistory(scope, idSchema.parse(req.params['id'])));
  }),

  create: wardHandler('Failed to create booking', async (scope, req, res) => {
    const data = createBookingInput.parse(req.body);
    sendCreated(res, await bedBookingsService.createBooking(scope, data));
  }),

  update: wardHandler('Failed to update booking', async (scope, req, res) => {
    const id = idSchema.parse(req.params['id']);
    const data = updateBookingSchema.parse(req.body);
    sendSuccess(res, await bedBookingsService.updateBooking(scope, id, data));
  }),

  admit: wardHandler('Failed to admit patient', async (scope, req, res) => {
    const id = idSchema.parse(req.params['id']);
    sendSuccess(res, await bedBookingsService.admitBooking(scope, id, admitSchema.parse(req.body)));
  }),

  transfer: wardHandler('Failed to transfer patient', async (scope, req, res) => {
    const id = idSchema.parse(req.params['id']);
    sendSuccess(
      res,
      await bedBookingsService.transferBooking(scope, id, transferSchema.parse(req.body)),
    );
  }),

  requestDischarge: wardHandler('Failed to request discharge', async (scope, req, res) => {
    const id = idSchema.parse(req.params['id']);
    const data = dischargeRequestSchema.parse(req.body);
    sendSuccess(res, await bedBookingsService.requestDischarge(scope, id, data));
  }),

  withdrawDischargeRequest: wardHandler(
    'Failed to withdraw discharge request',
    async (scope, req, res) => {
      const id = idSchema.parse(req.params['id']);
      sendSuccess(res, await bedBookingsService.withdrawDischargeRequest(scope, id));
    },
  ),

  discharge: wardHandler('Failed to discharge patient', async (scope, req, res) => {
    const id = idSchema.parse(req.params['id']);
    const data = dischargeSchema.parse(req.body ?? undefined);
    sendSuccess(res, await bedBookingsService.dischargeBooking(scope, id, data));
  }),

  cancel: wardHandler('Failed to cancel booking', async (scope, req, res) => {
    const id = idSchema.parse(req.params['id']);
    const { reason } = cancelSchema.parse(req.body ?? {});
    sendSuccess(res, await bedBookingsService.cancelBooking(scope, id, reason));
  }),

  cancelAdmission: wardHandler('Failed to cancel admission', async (scope, req, res) => {
    const id = idSchema.parse(req.params['id']);
    const { reason } = cancelSchema.parse(req.body ?? {});
    sendSuccess(res, await bedBookingsService.cancelAdmission(scope, id, reason));
  }),
};
