
function paramId(req: Request, paramName = 'id'): string {
  const p = req.params[paramName];
  if (Array.isArray(p)) return p[0] || '';
  return p || '';
}

import type { Request, Response } from 'express';

import { pool } from '@/db/pool.js';
import { UnauthorizedError } from '@/http/errors.js';
import { toAppError } from '@/http/toAppError.js';
import { sendPagedList, wantsPagedList } from '@/shared/index.js';

import { articleListSpec } from './articles.list.js';
import {
  articleFeedbackSchema,
  assignTicketSchema,
  createAiConversationSchema,
  createArticleSchema,
  createInternalNoteSchema,
  createTicketMessageSchema,
  createTicketSchema,
  sendAiMessageSchema,
  updateArticleSchema,
  updateTicketSchema,
} from './support.schema.js';
import { supportService } from './support.service.js';

// ── Legal Document Handler ───────────────────────────────────────────────────

export const getLegalDocument = async (req: Request, res: Response) => {
  try {
    const type = req.query['type'] as 'TERMS' | 'PRIVACY';
    if (type !== 'TERMS' && type !== 'PRIVACY') {
      res.status(400).json({ error: 'Invalid document type' });
      return;
    }
    const doc = await supportService.getLegalDocument(type);
    if (!doc) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }
    res.json(doc);
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
};

// ── Categories & Knowledge Articles (Public/Patient) ─────────────────────────

export const getCategories = (_req: Request, res: Response) => {
  try {
    const categories = supportService.getCategories();
    res.json({ categories });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch categories' });
  }
};

export const getArticles = async (req: Request, res: Response) => {
  try {
    const category = req.query['category'] as string | undefined;
    const query = (req.query['q'] || req.query['search']) as string | undefined;
    const articles = await supportService.getPublishedArticles(category, query);
    res.json({ articles, total: articles.length });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch articles' });
  }
};

export const getArticleDetail = async (req: Request, res: Response) => {
  try {
    const article = await supportService.getArticleDetail(paramId(req));
    res.json(article);
  } catch (error) {
    throw toAppError(error, 'Failed to fetch article');
  }
};

export const submitArticleFeedback = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      throw new UnauthorizedError('Authentication required');
    }
    const parsed = articleFeedbackSchema.parse(req.body);
    const isHelpful = parsed.isHelpful !== undefined ? parsed.isHelpful : Boolean(parsed.helpful);
    const counts = await supportService.submitArticleFeedback(paramId(req), userId, isHelpful);
    res.json({ success: true, ...counts });
  } catch (error) {
    throw toAppError(error, 'Failed to submit feedback');
  }
};

export const getFAQs = async (req: Request, res: Response) => {
  try {
    const category = req.query['category'] as string | undefined;
    const faqs = supportService.getFAQs(category);
    res.json(faqs);
    return;
  } catch (error) {
    console.error('Error in getFAQs:', error);
    res.status(500).json({ error: 'Internal server error' });
    return;
  }
};

export const getContactInfo = async (_req: Request, res: Response) => {
  try {
    const info = supportService.getContactInfo();
    res.json(info);
    return;
  } catch (error) {
    console.error('Error in getContactInfo:', error);
    res.status(500).json({ error: 'Internal server error' });
    return;
  }
};

export const getAboutInfo = async (_req: Request, res: Response) => {
  try {
    const info = supportService.getAboutInfo();
    res.json(info);
    return;
  } catch (error) {
    console.error('Error in getAboutInfo:', error);
    res.status(500).json({ error: 'Internal server error' });
    return;
  }
};

export const getSystemLinks = async (_req: Request, res: Response) => {
  try {
    const links = supportService.getSystemLinks();
    res.json(links);
    return;
  } catch (error) {
    console.error('Error in getSystemLinks:', error);
    res.status(500).json({ error: 'Internal server error' });
    return;
  }
};

/* ---------------- User App Preferences ---------------- */

export const getUserPreferences = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const preferences = await supportService.getUserPreferences(userId);
    res.json(preferences);
    return;
  } catch (error) {
    console.error('Error in getUserPreferences:', error);
    res.status(500).json({ error: 'Internal server error' });
    return;
  }
};

export const saveUserPreferences = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const preferences = req.body;
    if (!preferences || typeof preferences !== 'object') {
      res.status(400).json({ error: 'Preferences payload must be an object' });
      return;
    }

    const saved = await supportService.saveUserPreferences(userId, preferences);
    res.json(saved);
    return;
  } catch (error) {
    console.error('Error in saveUserPreferences:', error);
    res.status(500).json({ error: 'Internal server error' });
    return;
  }
};

export const resetUserPreferences = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const result = await supportService.resetUserPreferences(userId);
    res.json(result);
    return;
  } catch (error) {
    console.error('Error in resetUserPreferences:', error);
    res.status(500).json({ error: 'Internal server error' });
    return;
  }
};

/* ---------------- Privacy Concerns & Data Requests ---------------- */

export const raisePrivacyConcern = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id || req.body.userId;
    const userType = req.user?.role || req.body.userType || 'DOCTOR';
    const { category, details, subject } = req.body;

    if (!userId || !category || !details) {
      res.status(400).json({ error: 'category and details are required' });
      return;
    }

    const result = await supportService.raisePrivacyConcern(
      userId,
      userType,
      category,
      details,
      subject,
    );
    res.status(201).json(result);
    return;
  } catch (error) {
    console.error('Error in raisePrivacyConcern:', error);
    res.status(500).json({ error: 'Internal server error' });
    return;
  }
};

export const requestDataExport = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id || req.body.userId;
    const userType = req.user?.role || req.body.userType || 'DOCTOR';
    const { format, details } = req.body;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const result = await supportService.requestDataExport(
      userId,
      userType,
      format || 'PDF',
      details,
    );
    res.status(201).json(result);
    return;
  } catch (error) {
    console.error('Error in requestDataExport:', error);
    res.status(500).json({ error: 'Internal server error' });
    return;
  }
};

export const requestDataErasure = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id || req.body.userId;
    const userType = req.user?.role || req.body.userType || 'DOCTOR';
    const { reason } = req.body;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const result = await supportService.requestDataErasure(userId, userType, reason);
    res.status(201).json(result);
    return;
  } catch (error) {
    console.error('Error in requestDataErasure:', error);
    res.status(500).json({ error: 'Internal server error' });
    return;
  }
};

export const getPrivacyRequests = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const requests = await supportService.getPrivacyRequests(userId);
    res.json(requests);
    return;
  } catch (error) {
    console.error('Error in getPrivacyRequests:', error);
    res.status(500).json({ error: 'Internal server error' });
    return;
  }
};

/* ---------------- Support Tickets ---------------- */


// ── Patient Tickets ──────────────────────────────────────────────────────────

export const getSupportTickets = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id || req.body?.userId;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const tickets = await supportService.getPatientTickets(userId);
    res.json(tickets);
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
};

export const createSupportTicket = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id || req.body?.userId;
    let userType = req.body?.userType || req.user?.role || 'patient';
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    if (userType.toUpperCase() !== 'DOCTOR') {
      const { rows } = await pool.query(
        'SELECT id FROM doctors WHERE id = $1 OR user_account_id = $1 LIMIT 1',
        [userId],
      );
      if (rows.length > 0) {
        userType = 'DOCTOR';
      }
    }

    const data = createTicketSchema.parse(req.body);
    const ticket = await supportService.createTicket(userId, userType, data);
    res.status(201).json(ticket);
  } catch (error) {
    throw toAppError(error, 'Failed to create support ticket');
  }
};

export const getPatientTicketDetails = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      throw new UnauthorizedError('Authentication required');
    }
    const details = await supportService.getPatientTicketDetails(paramId(req), userId);
    res.json(details);
  } catch (error) {
    throw toAppError(error, 'Failed to fetch ticket');
  }
};

export const createPatientTicketMessage = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      throw new UnauthorizedError('Authentication required');
    }
    const parsed = createTicketMessageSchema.parse(req.body);
    const msg = await supportService.addPatientMessage(paramId(req), userId, parsed.message);
    res.status(201).json(msg);
  } catch (error) {
    throw toAppError(error, 'Failed to post message');
  }
};

export const reopenTicket = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      throw new UnauthorizedError('Authentication required');
    }
    const ticket = await supportService.reopenTicket(paramId(req), userId);
    res.json(ticket);
  } catch (error) {
    throw toAppError(error, 'Failed to reopen ticket');
  }
};

// ── AI Conversation Endpoints (Patient) ──────────────────────────────────────

export const createAiConversation = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      throw new UnauthorizedError('Authentication required');
    }
    const parsed = createAiConversationSchema.parse(req.body);
    const conversation = await supportService.startAiConversation(
      userId,
      parsed.contextType,
      parsed.contextEntityId,
    );
    res.status(201).json({ conversationId: conversation.id, ...conversation });
  } catch (error) {
    throw toAppError(error, 'Failed to start conversation');
  }
};

export const getAiConversation = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      throw new UnauthorizedError('Authentication required');
    }
    const conv = await supportService.getAiConversation(paramId(req), userId);
    res.json(conv);
  } catch (error) {
    throw toAppError(error, 'Failed to fetch conversation');
  }
};

export const sendAiMessage = async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      throw new UnauthorizedError('Authentication required');
    }
    const parsed = sendAiMessageSchema.parse(req.body);
    const reply = await supportService.sendAiMessage(userId, paramId(req), parsed.message);
    res.json(reply);
  } catch (error) {
    throw toAppError(error, 'Failed to process AI message');
  }
};

// ── Agents Listing (Admin & Assignment) ───────────────────────────────────────

export const getActiveAgents = async (_req: Request, res: Response) => {
  try {
    const agents = await supportService.getActiveAgents();
    res.json({ agents });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch support agents' });
  }
};

// ── Admin Support Workspace Endpoints ────────────────────────────────────────

export const getAdminMetrics = async (req: Request, res: Response) => {
  try {
    const userType = req.query['userType'] as string | undefined;
    const metrics = await supportService.getAdminMetrics(userType);
    res.json(metrics);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch support metrics' });
  }
};

/** The admin ticket list's filters, as the queue sends them. */
const ticketFiltersOf = (req: Request) => ({
  userType: req.query['userType'] as string | undefined,
  status: req.query['status'] as string | undefined,
  category: req.query['category'] as string | undefined,
  priority: req.query['priority'] as string | undefined,
  assignedTo: req.query['assignedTo'] as string | undefined,
  search: (req.query['search'] || req.query['q']) as string | undefined,
  page: req.query['page'] ? parseInt(req.query['page'] as string, 10) : undefined,
  limit: req.query['limit'] ? parseInt(req.query['limit'] as string, 10) : undefined,
});

/**
 * After a ticket is changed from the queue (it asks with `with=queue` and its list filters):
 * what it would otherwise load again: the ticket with its messages and history, the queue's
 * page, and the figures of its cards. A part that cannot be read is null; the queue then
 * loads it itself. Nothing is added without `with=queue`.
 */
async function queueAfterChange(req: Request, id: string) {
  if (req.query['with'] !== 'queue') return {};
  const filters = ticketFiltersOf(req);
  const { userType } = filters;
  const [details, page, metrics, all] = await Promise.all([
    supportService.getAdminTicketDetails(id).catch(() => null),
    supportService.getAdminTickets(filters).catch(() => null),
    supportService.getAdminMetrics(userType).catch(() => null),
    supportService.getAdminTickets({ userType, page: 1, limit: 1 }).catch(() => null),
  ]);
  return { queue: { details, page, metrics, total: all?.total ?? null } };
}

export const getAdminTickets = async (req: Request, res: Response) => {
  try {
    const result = await supportService.getAdminTickets(ticketFiltersOf(req));
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch admin tickets' });
  }
};

export const getAdminTicketDetails = async (req: Request, res: Response) => {
  try {
    const details = await supportService.getAdminTicketDetails(paramId(req));
    res.json(details);
  } catch (error) {
    throw toAppError(error, 'Failed to fetch ticket');
  }
};

export const updateTicketProperties = async (req: Request, res: Response) => {
  try {
    const adminId = req.user?.id || 'admin';
    const parsed = updateTicketSchema.parse(req.body);
    const updated = await supportService.updateTicketProperties(paramId(req), adminId, parsed);
    res.json({ ...updated, ...(await queueAfterChange(req, paramId(req))) });
  } catch (error) {
    throw toAppError(error, 'Failed to update ticket');
  }
};

export const assignTicket = async (req: Request, res: Response) => {
  try {
    const adminId = req.user?.id || 'admin';
    const parsed = assignTicketSchema.parse(req.body);
    const targetAgentId = parsed.assignedTo !== undefined ? parsed.assignedTo : parsed.agentId || null;
    const updated = await supportService.assignTicket(paramId(req), adminId, targetAgentId);
    res.json({ ...updated, ...(await queueAfterChange(req, paramId(req))) });
  } catch (error) {
    throw toAppError(error, 'Failed to assign ticket');
  }
};

export const addAdminReply = async (req: Request, res: Response) => {
  try {
    const adminId = req.user?.id || 'admin';
    const adminName = req.user?.email || 'Support Agent';
    const parsed = createTicketMessageSchema.parse(req.body);
    const msg = await supportService.addAdminReply(
      paramId(req),
      adminId,
      adminName,
      parsed.message,
      parsed.statusChange,
    );
    res.status(201).json({ ...msg, ...(await queueAfterChange(req, paramId(req))) });
  } catch (error) {
    throw toAppError(error, 'Failed to send admin reply');
  }
};

export const addInternalNote = async (req: Request, res: Response) => {
  try {
    const adminId = req.user?.id || 'admin';
    const adminName = req.user?.email || 'Staff Member';
    const parsed = createInternalNoteSchema.parse(req.body);
    const noteContent = parsed.note || parsed.message || '';
    const note = await supportService.addInternalNote(paramId(req), adminId, adminName, noteContent);
    res.status(201).json({ ...note, ...(await queueAfterChange(req, paramId(req))) });
  } catch (error) {
    throw toAppError(error, 'Failed to add internal note');
  }
};

export const generateAiSummary = async (req: Request, res: Response) => {
  try {
    const summary = await supportService.generateAiSummary(paramId(req));
    res.json(summary);
  } catch (error) {
    throw toAppError(error, 'Failed to generate AI summary');
  }
};

// ── Admin Knowledge Base CMS ─────────────────────────────────────────────────

export const getAdminArticles = async (req: Request, res: Response) => {
  if (wantsPagedList(req)) {
    await sendPagedList(req, res, articleListSpec);
    return;
  }
  try {
    const articles = await supportService.getAllArticlesAdmin();
    res.json({ articles });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch admin articles' });
  }
};

export const createAdminArticle = async (req: Request, res: Response) => {
  try {
    const adminId = req.user?.id || 'admin';
    const parsed = createArticleSchema.parse(req.body);
    const article = await supportService.createArticle(adminId, { ...parsed, slug: parsed.slug || undefined });
    res.status(201).json(article);
  } catch (error) {
    throw toAppError(error, 'Failed to create article');
  }
};

export const updateAdminArticle = async (req: Request, res: Response) => {
  try {
    const adminId = req.user?.id || 'admin';
    const parsed = updateArticleSchema.parse(req.body);
    const article = await supportService.updateArticle(adminId, paramId(req), parsed);
    res.json(article);
  } catch (error) {
    throw toAppError(error, 'Failed to update article');
  }
};

export const deleteAdminArticle = async (req: Request, res: Response) => {
  try {
    const result = await supportService.deleteArticle(paramId(req));
    res.json(result);
  } catch (error) {
    throw toAppError(error, 'Failed to delete article');
  }
};
