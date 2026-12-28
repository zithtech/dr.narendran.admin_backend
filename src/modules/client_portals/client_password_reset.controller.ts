import type {Request, Response} from 'express';
import {z} from 'zod';

import {toAppError} from '@/http/toAppError.js';
import {extractRequestUrlContext} from '@/utils/portalUrl.js';

import {clientPasswordResetService} from './client_password_reset.service.js';

const forgotSchema = z.object({
  email: z
    .string({error: 'Please enter a valid email address.'})
    .trim()
    .min(1, 'Please enter a valid email address.')
    .max(255, 'Please enter a valid email address.'),
});

const resetSchema = z.object({
  token: z
    .string({error: 'Reset token is required.'})
    .trim()
    .min(1, 'Reset token is required.'),
  password: z
    .string({error: 'New password is required.'})
    .min(1, 'New password is required.'),
});

function tokenFrom(req: Request): string {
  const fromQuery = req.query['token'];
  if (typeof fromQuery === 'string') return fromQuery.trim();
  const fromBody = (req.body as {token?: unknown} | undefined)?.token;
  return typeof fromBody === 'string' ? fromBody.trim() : '';
}

/** Client Portal forgot / reset password (public: the caller is not signed in). */
export const clientPasswordResetController = {
  async forgotPassword(req: Request, res: Response) {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const {email} = forgotSchema.parse({
        email: body['email'] ?? body['identifier'],
      });
      const result = await clientPasswordResetService.requestPasswordReset(
        email,
        extractRequestUrlContext(req),
      );
      res.json(result);
    } catch (err) {
      throw toAppError(err, 'Failed to process forgot password request');
    }
  },

  async verifyResetToken(req: Request, res: Response) {
    try {
      const token = tokenFrom(req);
      if (!token) {
        res.status(400).json({valid: false, error: 'Reset token is required.'});
        return;
      }
      const result = await clientPasswordResetService.verifyResetToken(token);
      res.status(result.valid ? 200 : 400).json(result);
    } catch (err) {
      throw toAppError(err, 'Failed to verify reset token');
    }
  },

  async resetPassword(req: Request, res: Response) {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const {token, password} = resetSchema.parse({
        token: body['token'],
        password: body['password'] ?? body['newPassword'],
      });
      await clientPasswordResetService.resetPasswordWithToken(token, password);
      res.json({message: 'Password has been reset successfully.'});
    } catch (err) {
      throw toAppError(err, 'Failed to reset password');
    }
  },
};
