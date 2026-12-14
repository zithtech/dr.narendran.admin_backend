import type { Request, Response } from 'express';
import { z } from 'zod';

import { AppError, NotFoundError } from '@/http/errors.js';
import { extractRequestOrigin } from '@/utils/portalUrl.js';

import { clientPortalsService } from './client_portals.service.js';

const schema = z.object({
  lab_id: z.string().uuid().optional(),
  username: z.string().min(3, 'Username must be at least 3 characters'),
  email: z.string().email('Must be a valid email').optional(),
  password: z.string().min(6, 'Password must be at least 6 characters').optional(),
  role: z.string().optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).default('ACTIVE'),
  sendEmail: z.boolean().optional(),
  portalBaseUrl: z.string().url().optional(),
});

const resetPasswordSchema = z.object({
  newPassword: z.string().min(6, 'New password must be at least 6 characters.'),
  sendEmail: z.boolean().optional(),
  portalBaseUrl: z.string().url().optional(),
});

const clientLoginSchema = z.object({
  username: z.string().optional(),
  password: z.string().min(1, 'Password is required'),
  portalToken: z.string().optional(),
});

function getParam(param: string | string[] | undefined): string {
  if (Array.isArray(param)) return param[0] ?? '';
  return param ?? '';
}

const uuidSchema = z.string().uuid();

/** Portal ids are UUIDs: anything else cannot exist (and would make Postgres throw). */
function getPortalId(param: string | string[] | undefined): string {
  const id = getParam(param);
  if (!uuidSchema.safeParse(id).success) throw new NotFoundError('Client portal record');
  return id;
}

export const clientPortalsController = {
  async getAll(req: Request, res: Response) {
    const users = await clientPortalsService.getAll({
      requestOrigin: extractRequestOrigin(req),
    });
    res.json(users);
  },

  async getAvailableLabs(_req: Request, res: Response) {
    const labs = await clientPortalsService.getAvailableLabs();
    res.json(labs);
  },

  async create(req: Request, res: Response) {
    try {
      const data = schema.parse(req.body);
      const user = await clientPortalsService.create(
        {
          lab_id: data.lab_id,
          username: data.username,
          email: data.email,
          password: data.password,
          role: data.role,
          status: data.status,
          sendEmail: data.sendEmail,
        },
        {
          requestOrigin: extractRequestOrigin(req),
          portalBaseUrl: data.portalBaseUrl,
        },
      );
      res.status(201).json(user);
    } catch (err: unknown) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: err.issues[0]?.message || 'Validation error' });
        return;
      }
      if (err instanceof AppError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: 'Failed to create client portal account' });
    }
  },

  async update(req: Request, res: Response) {
    try {
      const data = schema.parse(req.body);
      const id = getPortalId(req.params['id']);
      const user = await clientPortalsService.update(
        id,
        {
          lab_id: data.lab_id,
          username: data.username,
          email: data.email,
          password: data.password,
          role: data.role,
          status: data.status,
          sendEmail: data.sendEmail,
        },
        {
          requestOrigin: extractRequestOrigin(req),
          portalBaseUrl: data.portalBaseUrl,
        },
      );
      res.json(user);
    } catch (err: unknown) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: err.issues[0]?.message || 'Validation error' });
        return;
      }
      if (err instanceof AppError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: 'Failed to update client portal account' });
    }
  },

  async delete(req: Request, res: Response) {
    try {
      const id = getPortalId(req.params['id']);
      await clientPortalsService.delete(id);
      res.status(204).send();
    } catch (err: unknown) {
      if (err instanceof AppError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: 'Failed to delete client portal account' });
    }
  },

  async resetPassword(req: Request, res: Response) {
    try {
      const id = getPortalId(req.params['id']);
      const data = resetPasswordSchema.parse(req.body);
      const result = await clientPortalsService.resetPassword(
        id,
        {
          newPassword: data.newPassword,
          sendEmail: data.sendEmail,
          portalBaseUrl: data.portalBaseUrl,
        },
        {
          requestOrigin: extractRequestOrigin(req),
          portalBaseUrl: data.portalBaseUrl,
        },
      );
      res.json(result);
    } catch (err: unknown) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: err.issues[0]?.message || 'Validation error' });
        return;
      }
      if (err instanceof AppError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: 'Failed to reset password' });
    }
  },

  async resendInvite(req: Request, res: Response) {
    try {
      const id = getPortalId(req.params['id']);
      const portalBaseUrl =
        typeof (req.body as Record<string, unknown> | undefined)?.['portalBaseUrl'] === 'string'
          ? ((req.body as Record<string, unknown>)['portalBaseUrl'] as string)
          : undefined;
      const result = await clientPortalsService.resendInvite(id, {
        requestOrigin: extractRequestOrigin(req),
        portalBaseUrl,
      });
      res.json(result);
    } catch (err: any) {
      if (err instanceof AppError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      res.status(400).json({ error: err.message || 'Failed to resend invite' });
    }
  },

  async verifyPortalToken(req: Request, res: Response) {
    try {
      const token = getParam(req.params['token']);
      const result = await clientPortalsService.verifyPortalToken(token);
      if (!result.valid) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ valid: false, error: err.message || 'Token verification failed' });
    }
  },

  async clientLogin(req: Request, res: Response) {
    try {
      const { username, password, portalToken } = clientLoginSchema.parse(req.body);
      const session = await clientPortalsService.clientLogin({
        username: username || undefined,
        passwordPlain: password,
        portalToken: portalToken || undefined,
      });
      res.json(session);
    } catch (err: any) {
      const msg = err.message || 'Invalid credentials';
      if (
        msg.includes('Invalid') ||
        msg.includes('inactive') ||
        msg.includes('Administrator')
      ) {
        res.status(401).json({ error: msg });
        return;
      }
      res.status(400).json({ error: msg });
    }
  },
};
