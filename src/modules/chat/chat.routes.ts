import { Router } from 'express';

import { requireAuth } from '@/http/middleware/authenticate.js';
import { requirePermissionOrPatient } from '@/http/middleware/rbac.middleware.js';
import { uploadSingle } from '@/http/middleware/uploadSingle.js';
import { ADMIN_CHAT_FILE_TYPES } from '@/modules/chat/fileValidation.js';

import { chatController } from './chat.controller.js';

export const chatRouter: Router = Router();

const uploadFile = uploadSingle('file', {
  allowed: ADMIN_CHAT_FILE_TYPES,
  maxBytes: 15 * 1024 * 1024,
});

const chatFallbackSlugs = ['SUPPORT', 'PATIENT_SUPPORT', 'DOCTOR_SUPPORT'];

const canReadChat = requirePermissionOrPatient('CHAT', 'read', ['SUPPORT', 'PATIENT_SUPPORT', 'DOCTOR_SUPPORT']);
const canCreateChat = requirePermissionOrPatient('CHAT', 'create', ['CHAT', 'SUPPORT', 'PATIENT_SUPPORT', 'DOCTOR_SUPPORT']);
const canDeleteChat = requirePermissionOrPatient('CHAT', 'delete', ['CHAT']);

chatRouter.get(
  '/doctors',
  requireAuth,
  requirePermissionOrPatient('CHAT', 'read', chatFallbackSlugs),
  canReadChat, chatController.getDoctors,
);
chatRouter.get(
  '/patients',
  requireAuth,
  requirePermissionOrPatient('CHAT', 'read', chatFallbackSlugs),
  canReadChat, chatController.getPatients,
);
chatRouter.get(
  '/others',
  requireAuth,
  requirePermissionOrPatient('CHAT', 'read', chatFallbackSlugs),
  canReadChat, chatController.getOtherUsers,
);
chatRouter.get(
  '/admins',
  requireAuth,
  requirePermissionOrPatient('CHAT', 'read', chatFallbackSlugs),
  canReadChat, chatController.getOtherUsers,
);
chatRouter.get(
  '/recipients',
  requireAuth,
  requirePermissionOrPatient('CHAT', 'read', chatFallbackSlugs),
  canReadChat, chatController.getRecipients,
);
chatRouter.get(
  '/my-patients',
  requireAuth,
  requirePermissionOrPatient('CHAT', 'read', chatFallbackSlugs),
  canReadChat, chatController.getMyPatients,
);
chatRouter.get(
  '/my-doctors',
  requireAuth,
  requirePermissionOrPatient('CHAT', 'read', chatFallbackSlugs),
  canReadChat, chatController.getMyDoctors,
);
chatRouter.get(
  '/conversations',
  requireAuth,
  requirePermissionOrPatient('CHAT', 'read', chatFallbackSlugs),
  canReadChat, chatController.getConversations,
);
chatRouter.post(
  '/conversations',
  requireAuth,
  requirePermissionOrPatient('CHAT', 'create', chatFallbackSlugs),
  canCreateChat, chatController.getOrCreateConversation,
);
chatRouter.get(
  '/conversations/:conversationId/messages',
  requireAuth,
  requirePermissionOrPatient('CHAT', 'read', chatFallbackSlugs),
  canReadChat,
  chatController.getMessages,
);
chatRouter.get(
  '/conversations/:conversationId/search',
  requireAuth,
  requirePermissionOrPatient('CHAT', 'read', chatFallbackSlugs),
  canReadChat,
  chatController.searchMessages,
);
chatRouter.post(
  '/conversations/:conversationId/attachments',
  requireAuth,
  requirePermissionOrPatient('CHAT', 'create', chatFallbackSlugs),
  canCreateChat,
  uploadFile,
  chatController.uploadAttachment,
);
chatRouter.get(
  '/conversations/:conversationId/messages/:messageId/attachment',
  requireAuth,
  requirePermissionOrPatient('CHAT', 'read', chatFallbackSlugs),
  canReadChat,
  chatController.getAttachment,
);
chatRouter.post(
  '/conversations/:conversationId/read',
  requireAuth,
  canReadChat,
  chatController.markAsRead,
);
chatRouter.delete(
  '/conversations/:conversationId/messages/:messageId',
  requireAuth,
  requirePermissionOrPatient('CHAT', 'delete', chatFallbackSlugs),
  canDeleteChat,
  chatController.deleteMessage,
);
