import { Router } from 'express';

import { requireAuth } from '@/http/middleware/authenticate.js';
import { uploadSingle } from '@/http/middleware/uploadSingle.js';
import { ADMIN_CHAT_FILE_TYPES } from '@/modules/chat/fileValidation.js';

import { chatController } from './chat.controller.js';
import { requireChatPermission, requirePatientDirectory } from './chatAccess.js';

export const chatRouter: Router = Router();

const uploadFile = uploadSingle('file', {
  allowed: ADMIN_CHAT_FILE_TYPES,
  maxBytes: 15 * 1024 * 1024,
});

// The live chat socket applies the same rules; see chatAccess.ts.
const canReadChat = requireChatPermission('read');
const canCreateChat = requireChatPermission('create');
const canDeleteChat = requireChatPermission('delete');

chatRouter.get(
  '/doctors',
  requireAuth,
  canReadChat,
  chatController.getDoctors,
);
chatRouter.get(
  '/patients',
  requireAuth,
  canReadChat,
  // The whole patient list: not opened by a support permission alone.
  requirePatientDirectory,
  chatController.getPatients,
);
chatRouter.get(
  '/others',
  requireAuth,
  canReadChat,
  chatController.getOtherUsers,
);
chatRouter.get(
  '/admins',
  requireAuth,
  canReadChat,
  chatController.getOtherUsers,
);
chatRouter.get(
  '/recipients',
  requireAuth,
  canReadChat,
  chatController.getRecipients,
);
chatRouter.get(
  '/my-patients',
  requireAuth,
  canReadChat,
  chatController.getMyPatients,
);
chatRouter.get(
  '/my-doctors',
  requireAuth,
  canReadChat,
  chatController.getMyDoctors,
);
chatRouter.get(
  '/conversations',
  requireAuth,
  canReadChat,
  chatController.getConversations,
);
chatRouter.get(
  '/unread-count',
  requireAuth,
  canReadChat,
  chatController.getUnreadCount,
);
chatRouter.post(
  '/conversations',
  requireAuth,
  canCreateChat,
  chatController.getOrCreateConversation,
);
chatRouter.get(
  '/conversations/:conversationId/messages',
  requireAuth,
  canReadChat,
  chatController.getMessages,
);
chatRouter.get(
  '/conversations/:conversationId/search',
  requireAuth,
  canReadChat,
  chatController.searchMessages,
);
chatRouter.post(
  '/conversations/:conversationId/attachments',
  requireAuth,
  canCreateChat,
  uploadFile,
  chatController.uploadAttachment,
);
chatRouter.get(
  '/conversations/:conversationId/messages/:messageId/attachment',
  requireAuth,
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
  canDeleteChat,
  chatController.deleteMessage,
);
