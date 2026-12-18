import { Router } from 'express';

import { requireAuth } from '@/http/middleware/authenticate.js';
import { requirePermission } from '@/http/middleware/rbac.middleware.js';
import * as controller from './attendance.controller.js';

export const attendanceRouter: Router = Router();

// All attendance endpoints require authentication
attendanceRouter.use(requireAuth);

// ----------------------------------------------------
// 1. Self-Service Routes (Doctor & Staff Personal App)
// ----------------------------------------------------
// Being signed in is not enough: the role needs DOCTOR_ATTENDANCE or ATTENDANCE.
// Read shows the user's own attendance; Create records punches and requests.
// A row on DOCTOR_ATTENDANCE that grants anything decides alone; otherwise
// ATTENDANCE opens it, even with an all-off DOCTOR_ATTENDANCE row (older role
// saves wrote one for every unticked module). The web admin applies the same
// rule: useOwnAttendanceAccess in PermissionContext.tsx.
const viewOwnAttendance = requirePermission('DOCTOR_ATTENDANCE', 'read', ['ATTENDANCE']);
const recordOwnAttendance = requirePermission('DOCTOR_ATTENDANCE', 'create', ['ATTENDANCE']);

attendanceRouter.get('/today-status', viewOwnAttendance, controller.getTodayStatus);
attendanceRouter.post('/punch', recordOwnAttendance, controller.punch);
attendanceRouter.get('/my-history', viewOwnAttendance, controller.getMyHistory);
attendanceRouter.post('/regularize', recordOwnAttendance, controller.submitRegularization);
attendanceRouter.get('/my-requests', viewOwnAttendance, controller.getMyRegularizations);

// ----------------------------------------------------
// 2. Admin Operations Routes
// ----------------------------------------------------
attendanceRouter.get(
  '/admin/dashboard',
  requirePermission('ATTENDANCE', 'read'),
  controller.getAdminDashboardSummary
);

attendanceRouter.get(
  '/admin/records',
  requirePermission('ATTENDANCE', 'read'),
  controller.getAdminRecords
);

attendanceRouter.delete(
  '/admin/records/:id',
  requirePermission('ATTENDANCE', 'delete'),
  controller.deleteRecord
);

attendanceRouter.post(
  '/admin/manual-entry',
  requirePermission('ATTENDANCE', 'create'),
  controller.createManualEntry
);

attendanceRouter.get(
  '/admin/shifts',
  requirePermission('ATTENDANCE', 'read'),
  controller.getAllShifts
);

attendanceRouter.post(
  '/admin/shifts',
  requirePermission('ATTENDANCE', 'create'),
  controller.createShift
);

attendanceRouter.put(
  '/admin/shifts/:id',
  requirePermission('ATTENDANCE', 'update'),
  controller.updateShift
);

attendanceRouter.post(
  '/admin/roster-assign',
  requirePermission('ATTENDANCE', 'update'),
  controller.assignUserShift
);

attendanceRouter.get(
  '/admin/regularizations',
  requirePermission('ATTENDANCE', 'read'),
  controller.getAllRegularizations
);

attendanceRouter.patch(
  '/admin/regularizations/:id',
  requirePermission('ATTENDANCE', 'update'),
  controller.reviewRegularization
);

attendanceRouter.get(
  '/admin/export',
  requirePermission('ATTENDANCE', 'read'),
  controller.exportAttendanceReport
);

