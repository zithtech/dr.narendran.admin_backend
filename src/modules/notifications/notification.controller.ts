import {type Request, type Response} from 'express';
import {z} from 'zod';

import {
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '@/http/errors.js';

import { rbacService } from '@/modules/rbac/rbac.service.js';

import {isNotificationCategory} from './notification.categories.js';
import {notificationPreferences} from './notification.preferences.js';
import {publishNotificationEvent} from './notification.realtime.js';
import {notificationRepository} from './notification.repository.js';
import {notificationService} from './notification.service.js';
import {
  registerDeviceTokenSchema,
  sendNotificationSchema,
  testNotificationSchema,
  unregisterDeviceTokenSchema,
} from './notification.types.js';

const notificationPreferencesSchema = z
  .object({
    appointments: z.boolean().optional(),
    reminders: z.boolean().optional(),
    prescriptions: z.boolean().optional(),
    records: z.boolean().optional(),
    chat: z.boolean().optional(),
    announcements: z.boolean().optional(),
    // Accepted so a client can send back what GET returned; system cannot be turned off.
    system: z.boolean().optional(),
  })
  .strict();

function queryString(value: unknown): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' && first.trim() ? first.trim() : undefined;
}

function routeId(req: Request): string | undefined {
  const raw = req.params['id'];
  return Array.isArray(raw) ? raw[0] : raw;
}

function parseWithValidation<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new ValidationError('That request was not valid.', {
      details: {
        source: 'body',
        issues: result.error.issues,
      },
      cause: result.error,
    });
  }
  return result.data;
}

/**
 * Who may push an arbitrary title/body to another user (POST /notifications/send).
 *
 *  - Patients: never. Free-text pushes from a patient account to other users are a
 *    phishing vector.
 *  - Doctors: only to a PATIENT associated with them (unchanged rule).
 *  - Everyone else (admin and staff roles): only with an explicit RBAC grant -
 *    `create` on PATIENT_SUPPORT to notify a patient, on DOCTOR_SUPPORT to notify a
 *    doctor (general SUPPORT also qualifies). Super-admin / system roles pass via
 *    RBAC full access. The coarse role alone is never enough.
 */
async function assertCanSendNotification(
  user: NonNullable<Request['user']>,
  recipientType: 'PATIENT' | 'DOCTOR',
  recipientId: string,
): Promise<void> {
  const roleName = (user.rbacRole || user.role || '').trim();

  // Checked explicitly, before RBAC: patient roles get SUPPORT create by default
  // (to raise their own tickets), which must not let them push to other users.
  if (user.role === 'patient') {
    throw new ForbiddenError('You are not authorized to send notifications.');
  }

  if (user.role === 'doctor') {
    const isAuthorized =
      recipientType === 'PATIENT' &&
      (await notificationRepository.isDoctorAssociatedWithPatient(user.id, recipientId));
    if (!isAuthorized) {
      throw new ForbiddenError('You are not authorized to send notifications to this recipient.');
    }
    return;
  }

  const moduleSlug = recipientType === 'DOCTOR' ? 'DOCTOR_SUPPORT' : 'PATIENT_SUPPORT';
  const allowed = await rbacService.hasPermission(roleName, moduleSlug, 'create', ['SUPPORT']);
  if (!allowed) {
    throw new ForbiddenError('You do not have permission to send notifications.');
  }
}

export const notificationController = {
  /**
   * Send notification to a specific patient or doctor.
   * POST /api/notifications/send
   */
  async sendNotification(req: Request, res: Response): Promise<void> {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required.');
    }

    const input = parseWithValidation(sendNotificationSchema, req.body);
    await assertCanSendNotification(req.user, input.recipientType, input.recipientId);

    let result;
    if (input.recipientType === 'PATIENT') {
      result = await notificationService.sendToPatient(input.recipientId, {
        type: input.type,
        title: input.title,
        body: input.body,
        data: input.data as Record<string, string>,
      });
    } else {
      result = await notificationService.sendToDoctor(input.recipientId, {
        type: input.type,
        title: input.title,
        body: input.body,
        data: input.data as Record<string, string>,
      });
    }

    res.status(200).json({
      success: true,
      message: 'Notification sent successfully',
      data: result,
    });
  },

  /**
   * Safe test push notification endpoint (development / verification).
   * POST /api/notifications/test
   */
  async sendTestNotification(req: Request, res: Response): Promise<void> {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required.');
    }
    const input = parseWithValidation(testNotificationSchema, req.body);
    const result = await notificationService.sendToUser(req.user.id, {
      type: (input.data?.['type'] as string) || 'GENERAL',
      title: input.title,
      body: input.body,
      data: input.data as Record<string, string>,
    });
    res.status(200).json({
      success: true,
      message: 'Test notification dispatched',
      data: result,
    });
  },

  /**
   * Register or reactivate device FCM token.
   * POST /api/notifications/devices/register
   */
  async registerDevice(req: Request, res: Response): Promise<void> {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required.');
    }
    const input = parseWithValidation(registerDeviceTokenSchema, req.body);
    const device = await notificationService.registerDevice(req.user.id, input);
    res.status(200).json({
      success: true,
      message: 'Device registered successfully',
      data: device,
    });
  },

  /**
   * Unregister / deactivate device FCM token on logout.
   * DELETE /api/notifications/devices
   */
  async unregisterDevice(req: Request, res: Response): Promise<void> {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required.');
    }
    const input = parseWithValidation(unregisterDeviceTokenSchema, req.body);
    const deactivated = await notificationService.unregisterDevice(
      req.user.id,
      input.token,
    );
    res.status(200).json({
      success: true,
      message: deactivated
        ? 'Device unregistered successfully'
        : 'Token not found or already deactivated',
    });
  },

  /**
   * List in-app notifications for authenticated user with pagination and alias resolution.
   * GET /api/notifications
   */
  async getNotifications(req: Request, res: Response): Promise<void> {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required.');
    }
    const limit = Math.min(
      Math.max(parseInt((req.query['limit'] as string) || '20', 10), 1),
      100,
    );
    const page = Math.max(
      parseInt((req.query['page'] as string) || '1', 10),
      1,
    );
    const offset = (page - 1) * limit;

    let isRead: boolean | undefined = undefined;
    if (req.query['isRead'] === 'true') isRead = true;
    else if (req.query['isRead'] === 'false') isRead = false;

    const userIds = await notificationService.resolveUserIdsForContext(
      req.user,
    );

    const type = queryString(req.query['type']);
    const search = queryString(req.query['search']);
    const categoryParam = queryString(req.query['category']);
    const category =
      categoryParam && isNotificationCategory(categoryParam)
        ? categoryParam
        : undefined;

    const result = await notificationRepository.getUserNotifications(
      userIds,
      limit,
      offset,
      isRead,
      type,
      {search, category},
    );

    res.status(200).json({
      success: true,
      data: result.notifications,
      meta: {
        total: result.total,
        page,
        limit,
        totalPages: Math.ceil(result.total / limit),
      },
    });
  },

  /**
   * Get unread notification count across all user aliases.
   * GET /api/notifications/unread-count
   */
  async getUnreadCount(req: Request, res: Response): Promise<void> {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required.');
    }
    const userIds = await notificationService.resolveUserIdsForContext(
      req.user,
    );
    const count = await notificationRepository.getUnreadCount(userIds);
    res.status(200).json({
      success: true,
      count,
    });
  },

  /**
   * Mark a single notification as read.
   * PATCH /api/notifications/:id/read
   */
  async markAsRead(req: Request, res: Response): Promise<void> {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required.');
    }
    const notificationId = Array.isArray(req.params['id'])
      ? req.params['id'][0]
      : req.params['id'];
    if (!notificationId) {
      res
        .status(400)
        .json({success: false, message: 'Notification ID is required'});
      return;
    }
    const userIds = await notificationService.resolveUserIdsForContext(
      req.user,
    );
    const success = await notificationRepository.markAsRead(
      userIds,
      notificationId,
    );
    if (!success) {
      throw new NotFoundError('Notification not found or access denied');
    }
    void publishNotificationEvent({
      kind: 'read',
      userIds,
      ids: [notificationId],
    });
    res.status(200).json({
      success: true,
      message: 'Notification marked as read',
    });
  },

  /**
   * Mark all notifications for user as read.
   * PATCH /api/notifications/read-all
   */
  async markAllAsRead(req: Request, res: Response): Promise<void> {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required.');
    }
    const userIds = await notificationService.resolveUserIdsForContext(
      req.user,
    );
    const count = await notificationRepository.markAllAsRead(userIds);
    if (count > 0) {
      void publishNotificationEvent({kind: 'read_all', userIds});
    }
    res.status(200).json({
      success: true,
      message: 'All notifications marked as read',
      count,
    });
  },

  /**
   * Server-side authorization check for notification deep-link destination.
   * GET /api/notifications/:id/destination
   */
  async getNotificationDestination(req: Request, res: Response): Promise<void> {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required.');
    }
    const notificationId = Array.isArray(req.params['id'])
      ? req.params['id'][0]
      : req.params['id'];
    if (!notificationId) {
      res
        .status(400)
        .json({success: false, message: 'Notification ID is required'});
      return;
    }

    const userIds = await notificationService.resolveUserIdsForContext(
      req.user,
    );
    const notif = await notificationRepository.getNotificationById(
      userIds,
      notificationId,
    );

    if (!notif) {
      throw new NotFoundError('Notification not found or access denied');
    }

    if (notif.entityType && notif.entityId) {
      const isAuthorized = await notificationRepository.verifyEntityOwnership(
        userIds,
        notif.entityType,
        notif.entityId,
      );
      if (!isAuthorized) {
        throw new ForbiddenError(
          'You do not have permission to access the destination of this notification',
        );
      }
    }

    res.status(200).json({
      success: true,
      data: {
        notificationId: notif.id,
        route: notif.route,
        entityType: notif.entityType,
        entityId: notif.entityId,
        data: notif.data,
      },
    });
  },

  /**
   * Delete one of the user's notifications.
   * DELETE /api/notifications/:id
   */
  async deleteNotification(req: Request, res: Response): Promise<void> {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required.');
    }
    const notificationId = routeId(req);
    if (!notificationId) {
      res
        .status(400)
        .json({success: false, message: 'Notification ID is required'});
      return;
    }
    const userIds = await notificationService.resolveUserIdsForContext(
      req.user,
    );
    const deleted = await notificationRepository.deleteNotification(
      userIds,
      notificationId,
    );
    if (!deleted) {
      throw new NotFoundError('Notification not found or access denied');
    }
    void publishNotificationEvent({
      kind: 'deleted',
      userIds,
      ids: [notificationId],
    });
    res.status(200).json({success: true, message: 'Notification deleted'});
  },

  /**
   * Delete all of the user's notifications.
   * DELETE /api/notifications
   */
  async clearAll(req: Request, res: Response): Promise<void> {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required.');
    }
    const userIds = await notificationService.resolveUserIdsForContext(
      req.user,
    );
    const count = await notificationRepository.clearAll(userIds);
    if (count > 0) {
      void publishNotificationEvent({kind: 'cleared', userIds});
    }
    res
      .status(200)
      .json({success: true, message: 'All notifications cleared', count});
  },

  /**
   * The user's notification category switches.
   * GET /api/notifications/preferences
   */
  async getPreferences(req: Request, res: Response): Promise<void> {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required.');
    }
    const data = await notificationPreferences.get(req.user.id);
    res.status(200).json({success: true, data});
  },

  /**
   * Change some of the user's notification category switches.
   * PUT /api/notifications/preferences   body: { appointments?: boolean, ... }
   */
  async updatePreferences(req: Request, res: Response): Promise<void> {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required.');
    }
    const changes = parseWithValidation(
      notificationPreferencesSchema,
      req.body ?? {},
    );
    const data = await notificationPreferences.update(req.user.id, changes);
    res.status(200).json({success: true, data});
  },
};
