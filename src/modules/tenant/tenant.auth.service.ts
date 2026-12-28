/* eslint-disable */
// @ts-nocheck
import crypto from 'crypto';
import { hash, verify } from 'argon2';
import { pool } from '@/db/pool.js';
import { isTenantId } from '@/db/tenantContext.js';
import { getTenantPool } from '@/db/tenant-pool.js';
import { env } from '@/config/env.js';
import { BadRequestError, ForbiddenError, UnauthorizedError } from '@/http/errors.js';
import {
  generatePasswordResetEmailHtml,
  generatePasswordResetEmailText,
} from '@/templates/passwordResetEmail.js';
import { settingsService } from '@/modules/settings/settings.service.js';
import { type PortalUrlContext, resolveEmailLinkBaseUrl } from '@/utils/portalUrl.js';
import {
  ADMIN_RESET_PATH,
  CLIENT_RESET_ACCOUNT_TABLES,
  isClientResetAccountTable,
  WRONG_PORTAL_FOR_ADMIN_MESSAGE,
} from '@/utils/passwordResetPortal.js';

export function validatePasswordStrength(password: string): { isValid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!password || password.length < 8) {
    errors.push('Password must be at least 8 characters long.');
  }
  if (!/[A-Z]/.test(password)) {
    errors.push('Password must contain at least one uppercase letter.');
  }
  if (!/[a-z]/.test(password)) {
    errors.push('Password must contain at least one lowercase letter.');
  }
  if (!/[0-9]/.test(password)) {
    errors.push('Password must contain at least one number.');
  }
  if (!/[!@#$%^&*(),.?":{}|<>_\-\\\/+=]/.test(password)) {
    errors.push('Password must contain at least one special character.');
  }
  return {
    isValid: errors.length === 0,
    errors,
  };
}

async function verifyPasswordSafe(hashStr: string | null | undefined, plain: string): Promise<boolean> {
  if (!hashStr || !plain) return false;
  try {
    const isValid = await verify(hashStr, plain);
    if (isValid) return true;
  } catch {
    // Argon2 threw (e.g. malformed or not argon2 hash)
  }
  return hashStr === plain;
}

/** An account accepted by the central admin login. */
export interface AdminLoginAccount {
  id: string;
  username: string;
  role: string;
  /** The account's tenant; null means the home tenant of this database. */
  tenantId: string | null;
}

export class TenantAuthService {
  async getDatabaseNameForTenantCode(
    tenantCode: string,
  ): Promise<string | null> {
    const client = await pool.connect();
    try {
      const { rows } = await client.query(
        'SELECT database_name FROM tenants WHERE tenant_code = $1',
        [tenantCode],
      );
      if (rows.length === 0) return null;
      return rows[0].database_name;
    } finally {
      client.release();
    }
  }

  async login(tenantCode: string, username: string, passwordPlain: string) {
    const client = await pool.connect();
    try {
      const { rows } = await client.query(
        `
        SELECT a.id, a.username, a.password_hash, a.role, a.status, t.database_name, a.tenant_id::text AS tenant_id
        FROM tenant_admin_master_login a
        JOIN tenants t ON a.tenant_id = t.id
        WHERE a.username = $1 AND t.tenant_code = $2
      `,
        [username, tenantCode],
      );

      if (rows.length === 0) {
        throw new UnauthorizedError('Invalid credentials');
      }

      const user = rows[0];
      if (user.status !== 'ACTIVE') {
        throw new UnauthorizedError('Account is inactive');
      }

      const isValid = await verifyPasswordSafe(user.password_hash, passwordPlain);
      if (!isValid) {
        throw new UnauthorizedError('Invalid credentials');
      }

      return {
        id: user.id,
        username: user.username,
        role: user.role,
        tenantCode,
        databaseName: user.database_name,
        tenantId: user.tenant_id as string,
      };
    } finally {
      client.release();
    }
  }

  async adminLogin(username: string, passwordPlain: string): Promise<AdminLoginAccount> {
    const client = await pool.connect();
    try {
      const cleanIdentifier = (username || '').trim();

      // 1. Check admin_users table
      try {
        const { rows } = await client.query(
          `SELECT a.id, a.username, a.password_hash, a.role, a.status, r.is_system_role 
           FROM admin_users a
           LEFT JOIN rbac_roles r ON a.role = r.name
           WHERE lower(a.username) = lower($1)`,
          [cleanIdentifier],
        );

        if (rows.length > 0) {
          const user = rows[0];
          const isValid = await verifyPasswordSafe(user.password_hash, passwordPlain);
          if (isValid) {
            if (user.status && user.status.toUpperCase() !== 'ACTIVE') {
              throw new UnauthorizedError('Account is inactive');
            }
            if (user.role !== 'SUPER_ADMIN' && user.is_system_role === false) {
              throw new UnauthorizedError('Client portal accounts cannot access the Admin Portal. Please use the Client Portal login page.');
            }
            return {
              id: user.id,
              username: user.username,
              role: user.role,
              tenantId: null,
            };
          }
        }
      } catch (err: any) {
        if (err.message === 'Account is inactive' || (err.message && err.message.includes('Client portal'))) {
          throw err;
        }
      }

      // 2. Check user_accounts table (accounts created inside Admin Panel - Admin, Doctor, Patient, etc.)
      try {
        const { rows } = await client.query(
          `SELECT id, username, password_hash, role, status
           FROM user_accounts
           WHERE lower(username) = lower($1)
              OR lower(username) = lower(REGEXP_REPLACE($1, '\\s+', '', 'g'))`,
          [cleanIdentifier],
        );

        if (rows.length > 0) {
          const user = rows[0];
          const isValid = await verifyPasswordSafe(user.password_hash, passwordPlain);
          if (isValid) {
            if (user.status && user.status.toUpperCase() !== 'ACTIVE') {
              throw new UnauthorizedError('Account is inactive');
            }
            return {
              id: user.id,
              username: user.username,
              role: user.role,
              tenantId: null,
            };
          }
        }
      } catch (err: any) {
        if (err.message === 'Account is inactive') {
          throw err;
        }
      }

      // 3. Check master_admin_users table (Master Admin accounts like admin, master@drnarendran.com, etc.)
      try {
        const { rows } = await client.query(
          `SELECT id, name, email, password_hash, role, status
           FROM master_admin_users
           WHERE lower(email) = lower($1) OR lower(name) = lower($1)`,
          [cleanIdentifier],
        );

        if (rows.length > 0) {
          const user = rows[0];
          const isValid = await verifyPasswordSafe(user.password_hash, passwordPlain);
          if (isValid) {
            if (user.status && user.status.toUpperCase() !== 'ACTIVE') {
              throw new UnauthorizedError('Account is inactive');
            }
            return {
              id: user.id,
              username: user.email || user.name,
              role: user.role || 'SUPER_ADMIN',
              tenantId: null,
            };
          }
        }
      } catch (err: any) {
        if (err.message === 'Account is inactive') {
          throw err;
        }
      }

      // 4. Check tenant_admin_master_login (central table: rows of many tenants).
      //    The token must carry the tenant the matched account belongs to, never
      //    this database's home tenant; usernames are only unique per tenant, so
      //    every row with this username is checked and an ambiguous match refused.
      try {
        const { rows } = await client.query(
          `SELECT a.id, a.username, a.password_hash, a.role, a.status, a.tenant_id::text AS tenant_id
           FROM tenant_admin_master_login a
           JOIN tenants t ON t.id = a.tenant_id
           WHERE lower(a.username) = lower($1)`,
          [cleanIdentifier],
        );

        const matches = [];
        for (const row of rows) {
          if (await verifyPasswordSafe(row.password_hash, passwordPlain)) matches.push(row);
        }

        if (matches.length > 1) {
          // Same username and password at more than one tenant: the caller must
          // say which one, through the tenant login (tenant code).
          throw new Error('Invalid credentials');
        }

        const user = matches[0];
        if (user) {
          if (user.status && user.status.toUpperCase() !== 'ACTIVE') {
            throw new Error('Account is inactive');
          }
          if (!isTenantId(user.tenant_id)) {
            throw new Error('Invalid credentials');
          }
          return {
            id: user.id,
            username: user.username,
            role: user.role || 'ADMIN',
            tenantId: user.tenant_id,
          };
        }
      } catch (err: any) {
        if (err.message === 'Account is inactive' || err.message === 'Invalid credentials') {
          throw err;
        }
      }

      // 5. Fallback: Check users table (mobile app users)
      try {
        const { rows } = await client.query(
          `SELECT id, phone, email, password_hash, role
           FROM users
           WHERE deleted_at IS NULL
             AND (
               (email IS NOT NULL AND lower(email) = lower($1))
               OR phone = $1
               OR replace(replace(replace(phone, ' ', ''), '-', ''), '+', '') = replace(replace(replace($1, ' ', ''), '-', ''), '+', '')
             )`,
          [cleanIdentifier],
        );

        if (rows.length > 0) {
          const user = rows[0];
          const isValid = await verifyPasswordSafe(user.password_hash, passwordPlain);
          if (isValid) {
            return {
              id: user.id,
              username: user.email || user.phone,
              role: user.role || 'patient',
              tenantId: null,
            };
          }
        }
      } catch (_err) {
        // ignore
      }

      throw new UnauthorizedError('Invalid credentials');
    } finally {
      client.release();
    }
  }

  /**
   * Dedicated patient credential authentication across `user_accounts` (role = PATIENT)
   * and `users` (mobile/patient app users). Rejects non-patient accounts cleanly.
   */
  async patientLogin(username: string, passwordPlain: string) {
    const client = await pool.connect();
    try {
      const cleanIdentifier = (username || '').trim();

      // 1. Check user_accounts with PATIENT role
      const { rows: accountRows } = await client.query(
        `SELECT id, username, password_hash, role, status
         FROM user_accounts
         WHERE lower(username) = lower($1)
            OR lower(username) = lower(REGEXP_REPLACE($1, '\\s+', '', 'g'))`,
        [cleanIdentifier],
      );

      if (accountRows.length > 0) {
        const account = accountRows[0];
        const isValid = await verifyPasswordSafe(account.password_hash, passwordPlain);
        if (isValid) {
          const roleUpper = (account.role || '').trim().toUpperCase();
          if (roleUpper !== 'PATIENT' && !roleUpper.includes('PATIENT')) {
            throw new ForbiddenError('Only Patient accounts are permitted on Patient Login.');
          }
          if (account.status && account.status.toUpperCase() !== 'ACTIVE') {
            throw new UnauthorizedError('Account is inactive');
          }
          return {
            id: account.id,
            username: account.username,
            role: account.role,
          };
        }
      }

      // 2. Check users table (patient mobile/portal registrations)
      const { rows: userRows } = await client.query(
        `SELECT id, phone, email, password_hash, role
         FROM users
         WHERE deleted_at IS NULL
           AND (
             (email IS NOT NULL AND lower(email) = lower($1))
             OR phone = $1
             OR replace(replace(replace(phone, ' ', ''), '-', ''), '+', '') = replace(replace(replace($1, ' ', ''), '-', ''), '+', '')
           )`,
        [cleanIdentifier],
      );

      if (userRows.length > 0) {
        const user = userRows[0];
        const isValid = await verifyPasswordSafe(user.password_hash, passwordPlain);
        if (isValid) {
          const roleUpper = (user.role || 'patient').trim().toUpperCase();
          if (roleUpper !== 'PATIENT' && !roleUpper.includes('PATIENT')) {
            throw new ForbiddenError('Only Patient accounts are permitted on Patient Login.');
          }
          return {
            id: user.id,
            username: user.email || user.phone,
            role: 'PATIENT',
          };
        }
      }

      throw new UnauthorizedError('Invalid credentials');
    } finally {
      client.release();
    }
  }

  async resetPassword(identifier: string, newPasswordPlain: string): Promise<boolean> {
    const client = await pool.connect();
    try {
      const cleanIdentifier = (identifier || '').trim();
      const passwordHash = await hash(newPasswordPlain);

      let updated = false;

      // 1. Check & update user_accounts
      try {
        const res = await client.query(
          `UPDATE user_accounts 
           SET password_hash = $1, updated_at = NOW() 
           WHERE lower(username) = lower($2) 
              OR lower(username) = lower(REGEXP_REPLACE($2, '\\s+', '', 'g'))
           RETURNING id`,
          [passwordHash, cleanIdentifier],
        );
        if (res.rowCount && res.rowCount > 0) updated = true;
      } catch (_e) { }

      // 2. Check & update admin_users
      if (!updated) {
        try {
          const res = await client.query(
            `UPDATE admin_users 
             SET password_hash = $1, updated_at = NOW() 
             WHERE lower(username) = lower($2) 
             RETURNING id`,
            [passwordHash, cleanIdentifier],
          );
          if (res.rowCount && res.rowCount > 0) updated = true;
        } catch (_e) { }
      }

      // 3. Check & update master_admin_users
      if (!updated) {
        try {
          const res = await client.query(
            `UPDATE master_admin_users 
             SET password_hash = $1, updated_at = NOW() 
             WHERE lower(email) = lower($2) OR lower(name) = lower($2) 
             RETURNING id`,
            [passwordHash, cleanIdentifier],
          );
          if (res.rowCount && res.rowCount > 0) updated = true;
        } catch (_e) { }
      }

      // 4. Check & update tenant_admin_master_login
      if (!updated) {
        try {
          const res = await client.query(
            `UPDATE tenant_admin_master_login 
             SET password_hash = $1, updated_at = NOW() 
             WHERE lower(username) = lower($2) 
             RETURNING id`,
            [passwordHash, cleanIdentifier],
          );
          if (res.rowCount && res.rowCount > 0) updated = true;
        } catch (_e) { }
      }

      // 5. Check & update users
      if (!updated) {
        try {
          const res = await client.query(
            `UPDATE users 
             SET password_hash = $1, updated_at = NOW() 
             WHERE (email IS NOT NULL AND lower(email) = lower($2))
                OR phone = $2
                OR replace(replace(replace(phone, ' ', ''), '-', ''), '+', '') = replace(replace(replace($2, ' ', ''), '-', ''), '+', '')
             RETURNING id`,
            [passwordHash, cleanIdentifier],
          );
          if (res.rowCount && res.rowCount > 0) updated = true;
        } catch (_e) { }
      }

      return updated;
    } finally {
      client.release();
    }
  }

  async requestPasswordReset(
    identifier: string,
    urlContext?: PortalUrlContext,
  ): Promise<{ message: string }> {
    const client = await pool.connect();
    try {
      const cleanIdentifier = (identifier || '').trim().toLowerCase();
      if (!cleanIdentifier) {
        return { message: 'If an account exists with this email, you will receive a password reset link.' };
      }

      // Lookup user in admin_users, user_accounts, master_admin_users, tenant_admin_master_login, users
      let matchedUser: { id: string; email: string; name?: string; table: string } | null = null;

      // 1. admin_users
      try {
        const { rows } = await client.query(
          `SELECT id, username, name, first_name, last_name, logo_url FROM admin_users WHERE lower(username) = $1`,
          [cleanIdentifier],
        );
        if (rows.length > 0) {
          const u = rows[0];
          const fullName = u.name || [u.first_name, u.last_name].filter(Boolean).join(' ') || undefined;
          matchedUser = { id: u.id, email: u.username, name: fullName, table: 'admin_users' };
        }
      } catch (_e) { }

      // 2. user_accounts
      if (!matchedUser) {
        try {
          const { rows } = await client.query(
            `SELECT id, username, first_name, last_name, logo_url FROM user_accounts WHERE lower(username) = $1`,
            [cleanIdentifier],
          );
          if (rows.length > 0) {
            const u = rows[0];
            const fullName = [u.first_name, u.last_name].filter(Boolean).join(' ') || undefined;
            matchedUser = { id: u.id, email: u.username, name: fullName, table: 'user_accounts' };
          }
        } catch (_e) { }
      }

      // 3. doctors (if doctor account exists by email)
      if (!matchedUser) {
        try {
          const { rows } = await client.query(
            `SELECT id, email, name, first_name, last_name FROM doctors WHERE lower(email) = $1`,
            [cleanIdentifier],
          );
          if (rows.length > 0) {
            const u = rows[0];
            const rawName = u.name || [u.first_name, u.last_name].filter(Boolean).join(' ') || '';
            const docName = rawName ? (rawName.toLowerCase().startsWith('dr') ? rawName : `Dr. ${rawName}`) : undefined;
            matchedUser = { id: u.id, email: u.email, name: docName, table: 'doctors' };
          }
        } catch (_e) { }
      }

      // 4. staff (if staff account exists by email)
      if (!matchedUser) {
        try {
          const { rows } = await client.query(
            `SELECT id, email, name, first_name, last_name FROM staff WHERE lower(email) = $1`,
            [cleanIdentifier],
          );
          if (rows.length > 0) {
            const u = rows[0];
            const fullName = u.name || [u.first_name, u.last_name].filter(Boolean).join(' ') || undefined;
            matchedUser = { id: u.id, email: u.email, name: fullName, table: 'staff' };
          }
        } catch (_e) { }
      }

      // 5. master_admin_users
      if (!matchedUser) {
        try {
          const { rows } = await client.query(
            `SELECT id, email, name, first_name, last_name FROM master_admin_users WHERE lower(email) = $1`,
            [cleanIdentifier],
          );
          if (rows.length > 0) {
            const u = rows[0];
            const fullName = u.name || [u.first_name, u.last_name].filter(Boolean).join(' ') || undefined;
            matchedUser = { id: u.id, email: u.email, name: fullName, table: 'master_admin_users' };
          }
        } catch (_e) { }
      }

      // 6. users
      if (!matchedUser) {
        try {
          const { rows } = await client.query(
            `SELECT id, email, name FROM users WHERE lower(email) = $1`,
            [cleanIdentifier],
          );
          if (rows.length > 0) {
            matchedUser = { id: rows[0].id, email: rows[0].email, name: rows[0].name, table: 'users' };
          }
        } catch (_e) { }
      }

      // If user account exists, generate a token, invalidate existing tokens, and send email
      if (matchedUser) {
        const email = matchedUser.email;

        // Invalidate existing active Admin Portal reset tokens for this email
        // (Client Portal tokens belong to the separate client-portals/auth flow).
        await client.query(
          `UPDATE password_reset_tokens SET used = true
            WHERE lower(email) = $1 AND used = false
              AND (account_table IS NULL OR NOT (account_table = ANY($2::text[])))`,
          [email.toLowerCase(), [...CLIENT_RESET_ACCOUNT_TABLES]],
        );

        // Generate a unique, securely generated, time-limited token
        const token = crypto.randomBytes(32).toString('hex');
        const expiresAt = new Date(Date.now() + 30 * 60 * 1000); // 30 minutes expiration

        await client.query(
          `INSERT INTO password_reset_tokens (email, token, user_id, account_table, expires_at, used)
           VALUES ($1, $2, $3, $4, $5, false)`,
          [email.toLowerCase(), token, matchedUser.id, matchedUser.table, expiresAt],
        );

        // Only a server-configured origin: the request's Origin when it is on the
        // allowlist, else the configured app URL (see resolveEmailLinkBaseUrl).
        const cleanOrigin = resolveEmailLinkBaseUrl(urlContext).replace(/\/+$/, '');
        const resetUrl = `${cleanOrigin}${ADMIN_RESET_PATH}?token=${token}`;

        // Retrieve hospital branding settings (Hospital Name and Logo)
        let hospitalName = 'Dr. Narendran HMS';
        const hospitalSubtext = 'Clinical Management & Practitioner Portal';
        let logoUrl = `${cleanOrigin}/assets/brand-logo.png`;

        try {
          const branding = await settingsService.getSettings(matchedUser.id);
          if (branding?.fullName && branding.fullName !== 'System Administrator') {
            hospitalName = branding.fullName;
          } else if (branding?.firstName && branding.firstName !== 'System') {
            hospitalName = [branding.firstName, branding.lastName].filter(Boolean).join(' ');
          }
          if (branding?.logoUrl && branding.logoUrl.trim()) {
            logoUrl = branding.logoUrl.trim();
          }
        } catch (_err) { }

        // Send email via nodemailer
        try {
          const nodemailer = await import('nodemailer');
          const transporter = nodemailer.createTransport({
            host: env.SYSTEM_HOST,
            port: env.SYSTEM_PORT,
            secure: env.SYSTEM_SECURE,
            auth: {
              user: env.SYSTEM_EMAIL,
              pass: env.SYSTEM_APP_PASSWORD,
            },
          });

          const emailHtml = generatePasswordResetEmailHtml({
            name: matchedUser.name || matchedUser.email,
            resetUrl,
            expiresMinutes: 30,
            hospitalName,
            hospitalSubtext,
            logoUrl,
          });
          const emailText = generatePasswordResetEmailText({
            name: matchedUser.name || matchedUser.email,
            resetUrl,
            expiresMinutes: 30,
            hospitalName,
            hospitalSubtext,
          });

          await transporter.sendMail({
            from: `"${hospitalName}" <${env.SYSTEM_EMAIL}>`,
            to: email,
            subject: `Password Reset Request - ${hospitalName}`,
            text: emailText,
            html: emailHtml,
          });
        } catch (mailErr: any) {
          console.warn(`[TenantAuthService] Could not send password reset email to ${email}:`, mailErr?.message || mailErr);
          console.info(`[TenantAuthService] Reset password link (development): ${resetUrl}`);
        }
      }

      // Do not reveal whether an email address is registered or not
      return {
        message: 'If an account exists with this email, you will receive a password reset link.',
      };
    } finally {
      client.release();
    }
  }

  async verifyResetToken(token: string): Promise<{ valid: boolean; email?: string; error?: string }> {
    const cleanToken = (token || '').trim();
    if (!cleanToken) {
      return { valid: false, error: 'Reset token is required.' };
    }

    const client = await pool.connect();
    try {
      const { rows } = await client.query(
        `SELECT id, email, user_id, account_table, expires_at, used
         FROM password_reset_tokens
         WHERE token = $1`,
        [cleanToken],
      );

      if (rows.length === 0) {
        return { valid: false, error: 'This password reset link is invalid, expired, or has already been used.' };
      }

      const row = rows[0];
      if (isClientResetAccountTable(row.account_table)) {
        return { valid: false, error: WRONG_PORTAL_FOR_ADMIN_MESSAGE };
      }
      if (row.used) {
        return { valid: false, error: 'This password reset link has already been used.' };
      }

      const now = new Date();
      if (new Date(row.expires_at) <= now) {
        return { valid: false, error: 'This password reset link has expired. Please request a new one.' };
      }

      return { valid: true, email: row.email };
    } finally {
      client.release();
    }
  }

  async resetPasswordWithToken(token: string, newPasswordPlain: string): Promise<boolean> {
    const cleanToken = (token || '').trim();
    if (!cleanToken) {
      throw new BadRequestError('Reset token is required.');
    }

    // Validate password strength:
    // Minimum 8 characters, at least 1 uppercase, 1 lowercase, 1 number, 1 special character
    const strength = validatePasswordStrength(newPasswordPlain);
    if (!strength.isValid) {
      throw new BadRequestError(strength.errors.join(' '));
    }

    const client = await pool.connect();
    try {
      const { rows } = await client.query(
        `SELECT id, email, user_id, account_table, expires_at, used
         FROM password_reset_tokens
         WHERE token = $1`,
        [cleanToken],
      );

      if (rows.length > 0 && isClientResetAccountTable(rows[0].account_table)) {
        throw new BadRequestError(WRONG_PORTAL_FOR_ADMIN_MESSAGE);
      }
      if (rows.length === 0 || rows[0].used || new Date(rows[0].expires_at) <= new Date()) {
        throw new BadRequestError('This password reset link is invalid, expired, or has already been used.');
      }

      const tokenRecord = rows[0];
      const email = tokenRecord.email;
      const passwordHash = await hash(newPasswordPlain);

      // Update password in user tables matching this email/id
      let updated = false;

      // 1. user_accounts
      try {
        const res = await client.query(
          `UPDATE user_accounts SET password_hash = $1, updated_at = NOW() WHERE lower(username) = lower($2) RETURNING id`,
          [passwordHash, email],
        );
        if (res.rowCount && res.rowCount > 0) updated = true;
      } catch (_e) { }

      // 2. admin_users
      try {
        const res = await client.query(
          `UPDATE admin_users SET password_hash = $1, updated_at = NOW() WHERE lower(username) = lower($2) RETURNING id`,
          [passwordHash, email],
        );
        if (res.rowCount && res.rowCount > 0) updated = true;
      } catch (_e) { }

      // 3. master_admin_users
      try {
        const res = await client.query(
          `UPDATE master_admin_users SET password_hash = $1, updated_at = NOW() WHERE lower(email) = lower($2) RETURNING id`,
          [passwordHash, email],
        );
        if (res.rowCount && res.rowCount > 0) updated = true;
      } catch (_e) { }

      // 4. tenant_admin_master_login
      try {
        const res = await client.query(
          `UPDATE tenant_admin_master_login SET password_hash = $1, updated_at = NOW() WHERE lower(username) = lower($2) RETURNING id`,
          [passwordHash, email],
        );
        if (res.rowCount && res.rowCount > 0) updated = true;
      } catch (_e) { }

      // 5. users
      try {
        const res = await client.query(
          `UPDATE users SET password_hash = $1, updated_at = NOW() WHERE lower(email) = lower($2) RETURNING id`,
          [passwordHash, email],
        );
        if (res.rowCount && res.rowCount > 0) updated = true;
      } catch (_e) { }

      // Invalidate the reset token immediately after successful password reset
      await client.query(
        `UPDATE password_reset_tokens SET used = true WHERE id = $1`,
        [tokenRecord.id],
      );

      // Invalidate any other active Admin Portal reset tokens for this email as well
      await client.query(
        `UPDATE password_reset_tokens SET used = true
          WHERE lower(email) = lower($1) AND used = false
            AND (account_table IS NULL OR NOT (account_table = ANY($2::text[])))`,
        [email, [...CLIENT_RESET_ACCOUNT_TABLES]],
      );

      return true;
    } finally {
      client.release();
    }
  }
}

export const tenantAuthService = new TenantAuthService();
