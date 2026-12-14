/* eslint-disable */
// @ts-nocheck
import { resolveHomeTenantId } from './currentTenant.js';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { tenantAuthService } from './tenant.auth.service.js';
import { env } from '@/config/env.js';
import { signAccessToken } from '@/modules/auth/tokens.js';
import { scheduleOnboardingEmail } from '@/modules/onboarding/onboardingEmail.service.js';
import { settingsService } from '@/modules/settings/settings.service.js';
import type { UserRole } from '@/modules/users/users.types.js';

const loginSchema = z.preprocess(
  (val: unknown) => {
    if (val && typeof val === 'object') {
      const obj = val as Record<string, unknown>;
      const username = obj['username'] ?? obj['email'] ?? obj['identifier'];
      const tenantCode = obj['tenantCode'] ?? obj['tenant_code'];
      return { ...obj, username, tenantCode };
    }
    return val;
  },
  z.object({
    tenantCode: z.string().min(1, 'Tenant code is required.'),
    username: z.string().min(1, 'Username or email is required.'),
    password: z.string().min(1, 'Password is required.'),
  }),
);

export const TenantAuthController = {
  async login(req: Request, res: Response) {
    try {
      const { tenantCode, username, password } = loginSchema.parse(req.body);

      const user = await tenantAuthService.login(
        tenantCode,
        username,
        password,
      );

      const rawRole = (user.role || '').toLowerCase();
      const role: UserRole =
        rawRole === 'super_admin' || rawRole === 'admin'
          ? 'admin'
          : rawRole === 'doctor'
          ? 'doctor'
          : rawRole === 'patient'
          ? 'patient'
          : 'admin';

      const token = signAccessToken({
        sub: String(user.id),
        email: user.username || 'admin@drnarendran.com',
        role,
        tokenVersion: 0,
        tenantId: user.tenantId,
      }, { expiresIn: env.WEB_SESSION_EXPIRES_IN });

      let settings: any = null;
      try {
        settings = await settingsService.getSettings(String(user.id));
      } catch (_e) {
        // silent
      }

      res.json({
        token,
        role: user.role,
        id: user.id,
        username: user.username,
        firstName: settings?.firstName || '',
        lastName: settings?.lastName || '',
        fullName: settings?.fullName || '',
        logoUrl: settings?.logoUrl || '',
      });
    } catch (err: any) {
      if (
        err.message === 'Tenant not found' ||
        err.message === 'Invalid credentials' ||
        err.message === 'Account is inactive'
      ) {
        res.status(401).json({ error: err.message });
        return;
      }
      res.status(400).json({ error: 'Invalid request data' });
    }
  },

  async adminLogin(req: Request, res: Response) {
    try {
      const username = req.body.username || req.body.email || req.body.identifier;
      const password = req.body.password;

      if (!username || typeof username !== 'string' || !username.trim()) {
        res.status(400).json({ error: 'Username or email is required.' });
        return;
      }
      if (!password || typeof password !== 'string') {
        res.status(400).json({ error: 'Password is required.' });
        return;
      }

      const user = await tenantAuthService.adminLogin(username.trim(), password);

      const rawRole = (user.role || '').toLowerCase();
      const role: UserRole =
        rawRole === 'super_admin' || rawRole === 'admin'
          ? 'admin'
          : rawRole === 'doctor'
          ? 'doctor'
          : rawRole === 'patient'
          ? 'patient'
          : 'admin';

      const token = signAccessToken({
        sub: String(user.id),
        email: user.username || 'admin@drnarendran.com',
        role,
        tokenVersion: 0,
        // A central tenant-admin account carries its own tenant; accounts that
        // live in this database belong to its home tenant.
        tenantId: user.tenantId ?? (await resolveHomeTenantId()),
      }, { expiresIn: env.WEB_SESSION_EXPIRES_IN });

      let settings: any = null;
      try {
        settings = await settingsService.getSettings(String(user.id));
      } catch (_e) {
        // silent
      }

      res.json({
        token,
        role: user.role,
        id: user.id,
        username: user.username,
        firstName: settings?.firstName || '',
        lastName: settings?.lastName || '',
        fullName: settings?.fullName || '',
        logoUrl: settings?.logoUrl || '',
      });

      // First-login welcome email: async, once per account, never affects login.
      scheduleOnboardingEmail({
        userId: String(user.id),
        role: user.role,
        loginIdentifier: user.username,
        origin: req.get('origin'),
      });
    } catch (err: any) {
      if (
        err.message === 'Invalid credentials' ||
        err.message === 'Account is inactive' ||
        (err.message && err.message.includes('Client portal accounts'))
      ) {
        res.status(401).json({ error: err.message });
        return;
      }
      res.status(400).json({ error: err.message || 'Invalid request data' });
    }
  },

  async patientLogin(req: Request, res: Response) {
    try {
      const username = req.body.username || req.body.email || req.body.identifier || req.body.phone;
      const password = req.body.password;

      if (!username || typeof username !== 'string' || !username.trim()) {
        res.status(400).json({ error: 'Username, email, or phone is required.' });
        return;
      }
      if (!password || typeof password !== 'string') {
        res.status(400).json({ error: 'Password is required.' });
        return;
      }

      const user = await tenantAuthService.patientLogin(username.trim(), password);

      const token = signAccessToken({
        sub: String(user.id),
        email: user.username || 'patient@drnarendran.com',
        role: 'patient',
        tokenVersion: 0,
        tenantId: await resolveHomeTenantId(),
      });

      let settings: any = null;
      try {
        settings = await settingsService.getSettings(String(user.id));
      } catch (_e) {
        // silent
      }

      res.json({
        token,
        role: user.role,
        id: user.id,
        username: user.username,
        firstName: settings?.firstName || '',
        lastName: settings?.lastName || '',
        fullName: settings?.fullName || '',
        logoUrl: settings?.logoUrl || '',
      });
    } catch (err: any) {
      if (err.message && err.message.includes('Only Patient accounts')) {
        res.status(403).json({ error: err.message });
        return;
      }
      if (err.message === 'Invalid credentials' || err.message === 'Account is inactive') {
        res.status(401).json({ error: err.message });
        return;
      }
      res.status(400).json({ error: err.message || 'Invalid request data' });
    }
  },

  async forgotPassword(req: Request, res: Response) {
    try {
      const email = req.body.email || req.body.identifier || req.body.username || req.body.phone;
      if (!email || typeof email !== 'string' || !email.trim()) {
        res.status(400).json({ error: 'Please enter a valid email address.' });
        return;
      }

      const result = await tenantAuthService.requestPasswordReset(email.trim());
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to process forgot password request.' });
    }
  },

  async verifyResetToken(req: Request, res: Response) {
    try {
      const token = (req.query.token as string) || req.body.token;
      if (!token || typeof token !== 'string' || !token.trim()) {
        res.status(400).json({ valid: false, error: 'Reset token is required.' });
        return;
      }

      const result = await tenantAuthService.verifyResetToken(token.trim());
      if (!result.valid) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ valid: false, error: err.message || 'Failed to verify reset token.' });
    }
  },

  async resetPassword(req: Request, res: Response) {
    try {
      const token = req.body.token;
      const newPassword = req.body.password || req.body.newPassword;
      const identifier = req.body.identifier || req.body.username || req.body.email || req.body.phone;

      // Token-based password reset
      if (token && typeof token === 'string' && token.trim()) {
        if (!newPassword || typeof newPassword !== 'string') {
          res.status(400).json({ error: 'New password is required.' });
          return;
        }

        await tenantAuthService.resetPasswordWithToken(token.trim(), newPassword);
        res.json({ message: 'Password has been reset successfully.' });
        return;
      }

      // Backwards compatibility for direct identifier reset (e.g. in existing unit tests)
      if (identifier && typeof identifier === 'string') {
        if (!newPassword) {
          res.json({
            message: 'If an account exists with this email, you will receive a password reset link.',
            identifier: identifier.trim(),
          });
          return;
        }

        if (typeof newPassword !== 'string' || newPassword.length < 6) {
          res.status(400).json({ error: 'Password must be at least 6 characters long.' });
          return;
        }

        const updated = await tenantAuthService.resetPassword(identifier.trim(), newPassword);
        if (!updated) {
          res.status(404).json({ error: 'Account not found for the provided identifier.' });
          return;
        }

        res.json({ message: 'Password has been reset successfully.' });
        return;
      }

      res.status(400).json({ error: 'Reset token and new password are required.' });
    } catch (err: any) {
      res.status(400).json({ error: err.message || 'Failed to reset password.' });
    }
  },
};
