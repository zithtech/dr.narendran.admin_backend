import { Router } from 'express';

import { requireAuth } from '@/http/middleware/authenticate.js';
import { requirePermission } from '@/http/middleware/rbac.middleware.js';

import * as controller from './shifts.controller.js';

/**
 * Shift Management. Permissions come from the dynamic Roles & Permissions
 * module through two modules:
 * - SHIFT_MANAGEMENT: view / create / edit / delete shifts
 * - SHIFT_ASSIGNMENTS: view assignments & history (read), assign (create),
 *   manage assignments (update = edit, delete = cancel)
 */
export const shiftsRouter: Router = Router();

shiftsRouter.use(requireAuth);

const viewShifts = requirePermission('SHIFT_MANAGEMENT', 'read', ['SHIFT_ASSIGNMENTS']);
const viewAssignments = requirePermission('SHIFT_ASSIGNMENTS', 'read');

// Any signed-in user: their own shift (dashboards, attendance).
shiftsRouter.get('/me', controller.getMyShift);

shiftsRouter.get('/meta', viewShifts, controller.getMeta);
shiftsRouter.get('/users', viewAssignments, controller.listPeople);
shiftsRouter.get('/calendar', viewAssignments, controller.getCalendar);

shiftsRouter.get('/assignments', viewAssignments, controller.listAssignments);
shiftsRouter.post('/assignments', requirePermission('SHIFT_ASSIGNMENTS', 'create'), controller.createAssignments);
shiftsRouter.patch('/assignments/:id', requirePermission('SHIFT_ASSIGNMENTS', 'update'), controller.updateAssignment);
shiftsRouter.delete('/assignments/:id', requirePermission('SHIFT_ASSIGNMENTS', 'delete'), controller.cancelAssignment);

shiftsRouter.get('/', viewShifts, controller.listShifts);
shiftsRouter.post('/', requirePermission('SHIFT_MANAGEMENT', 'create'), controller.createShift);
shiftsRouter.get('/:id', viewShifts, controller.getShift);
shiftsRouter.put('/:id', requirePermission('SHIFT_MANAGEMENT', 'update'), controller.updateShift);
shiftsRouter.patch('/:id/status', requirePermission('SHIFT_MANAGEMENT', 'update'), controller.setShiftStatus);
shiftsRouter.delete('/:id', requirePermission('SHIFT_MANAGEMENT', 'delete'), controller.deleteShift);
