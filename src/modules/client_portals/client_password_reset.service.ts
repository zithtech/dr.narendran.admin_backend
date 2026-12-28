import {hash} from 'argon2';
import crypto from 'crypto';
import nodemailer from 'nodemailer';
import type {PoolClient} from 'pg';

import {env} from '@/config/env.js';
import {pool} from '@/db/pool.js';
import {BadRequestError} from '@/http/errors.js';
import {logger} from '@/lib/logger.js';
import {validatePasswordStrength} from '@/modules/tenant/tenant.auth.service.js';
import {
  generatePasswordResetEmailHtml,
  generatePasswordResetEmailText,
} from '@/templates/passwordResetEmail.js';
import {
  CLIENT_RESET_ACCOUNT_TABLES,
  CLIENT_RESET_PATH,
  type ClientResetAccountTable,
  isClientResetAccountTable,
} from '@/utils/passwordResetPortal.js';
import {
  type PortalUrlContext,
  resolveClientPortalEmailLinkBaseUrl,
} from '@/utils/portalUrl.js';

/**
 * Forgot / reset password for the Client Portal (lab portal accounts and partner
 * client_portals accounts), kept apart from the Admin Portal flow in TenantAuthService.
 *
 * Both flows share the password_reset_tokens table; account_table says which portal a
 * token belongs to. These endpoints only accept tokens whose account_table is one of
 * CLIENT_RESET_ACCOUNT_TABLES, and the admin endpoints refuse them, so an admin link can
 * never reset a client account (or open the client page) and the other way round.
 */
const RESET_TTL_MINUTES = 30;
const GENERIC_REQUEST_MESSAGE =
  'If a Client Portal account exists with this email, you will receive a password reset link.';
const INVALID_LINK_MESSAGE =
  'This password reset link is invalid, expired, or has already been used.';

interface ClientAccountMatch {
  id: string;
  email: string;
  table: ClientResetAccountTable;
  name?: string | undefined;
  portalName?: string | undefined;
}

interface TokenRow {
  id: string;
  email: string;
  user_id: string | null;
  account_table: string | null;
  expires_at: string | Date;
  used: boolean;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Queryable = Pick<PoolClient, 'query'>;

/** An active account that can sign in to the Client Portal, found by username or email. */
async function findClientAccount(
  client: Queryable,
  identifier: string,
): Promise<ClientAccountMatch | null> {
  // 1. Lab portal users (same lookup as lab-portal/auth/login). One email can hold several
  //    lab accounts: the token is for the active one used most recently.
  const labRows = await client.query<{
    id: string;
    email: string | null;
    username: string | null;
    lab_name: string | null;
  }>(
    `SELECT u.id, u.email, u.username, l.name AS lab_name
       FROM lab_portal_users u
       JOIN labs l ON u.lab_id = l.id
      WHERE (LOWER(u.username) = $1 OR LOWER(u.email) = $1)
        AND u.status = 'ACTIVE' AND l.status = 'ACTIVE'
      ORDER BY u.last_login_at DESC NULLS LAST, u.created_at DESC
      LIMIT 1`,
    [identifier],
  );
  const lab = labRows.rows[0];
  if (lab) {
    const email = (lab.email ?? '').trim();
    if (EMAIL_PATTERN.test(email)) {
      return {
        id: lab.id,
        email,
        table: 'lab_portal_users',
        name: lab.username ?? undefined,
        portalName: lab.lab_name ?? undefined,
      };
    }
  }

  // 2. Partner client portal accounts (same rules as client-portals/auth/login:
  //    administrator roles must use the Admin Portal).
  const portalRows = await client.query<{
    id: string;
    username: string;
    role: string | null;
    is_system_role: boolean | null;
  }>(
    `SELECT cp.id, cp.username, cp.role, r.is_system_role
       FROM client_portals cp
       LEFT JOIN rbac_roles r ON cp.role = r.name
      WHERE LOWER(cp.username) = $1 AND cp.status = 'ACTIVE'
      LIMIT 1`,
    [identifier],
  );
  const portal = portalRows.rows[0];
  if (
    portal &&
    portal.role !== 'SUPER_ADMIN' &&
    portal.is_system_role !== true &&
    EMAIL_PATTERN.test(portal.username.trim())
  ) {
    return {
      id: portal.id,
      email: portal.username.trim(),
      table: 'client_portals',
    };
  }

  return null;
}

async function sendClientResetEmail(
  match: ClientAccountMatch,
  resetUrl: string,
  baseUrl: string,
) {
  const portalName = match.portalName?.trim() || 'Client Portal';
  const options = {
    name: match.name || match.email,
    resetUrl,
    expiresMinutes: RESET_TTL_MINUTES,
    hospitalName: portalName,
    hospitalSubtext: 'Diagnostic & Partner Client Portal',
    logoUrl: `${baseUrl}/assets/brand-logo.png`,
  };
  try {
    const transporter = nodemailer.createTransport({
      host: env.SYSTEM_HOST,
      port: env.SYSTEM_PORT,
      secure: env.SYSTEM_SECURE,
      auth: {user: env.SYSTEM_EMAIL, pass: env.SYSTEM_APP_PASSWORD},
    });
    await transporter.sendMail({
      from: `"${portalName}" <${env.SYSTEM_EMAIL}>`,
      to: match.email,
      subject: `Client Portal Password Reset - ${portalName}`,
      text: generatePasswordResetEmailText(options),
      html: generatePasswordResetEmailHtml(options),
    });
  } catch (err) {
    logger.warn(
      {err: err instanceof Error ? err.message : err, account: match.table},
      '[ClientPasswordReset] Could not send password reset email',
    );
    if (!env.IS_PRODUCTION) {
      logger.info(
        {resetUrl},
        '[ClientPasswordReset] Reset password link (development)',
      );
    }
  }
}

function tokenProblem(row: TokenRow | undefined): string | null {
  if (!row || !isClientResetAccountTable(row.account_table))
    return INVALID_LINK_MESSAGE;
  if (row.used) return 'This password reset link has already been used.';
  if (new Date(row.expires_at) <= new Date()) {
    return 'This password reset link has expired. Please request a new one.';
  }
  return null;
}

export const clientPasswordResetService = {
  /** Emails a Client Portal reset link. The answer never says whether the account exists. */
  async requestPasswordReset(
    identifier: string,
    urlContext?: PortalUrlContext,
  ): Promise<{message: string}> {
    const cleanIdentifier = (identifier || '').trim().toLowerCase();
    if (!cleanIdentifier) return {message: GENERIC_REQUEST_MESSAGE};

    const client = await pool.connect();
    let match: ClientAccountMatch | null;
    let resetUrl: string;
    let baseUrl: string;
    try {
      match = await findClientAccount(client, cleanIdentifier);
      if (!match) return {message: GENERIC_REQUEST_MESSAGE};

      // Earlier Client Portal links for this email stop working; Admin Portal links do not.
      await client.query(
        `UPDATE password_reset_tokens SET used = true
          WHERE lower(email) = $1 AND used = false AND account_table = ANY($2::text[])`,
        [match.email.toLowerCase(), [...CLIENT_RESET_ACCOUNT_TABLES]],
      );

      const token = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + RESET_TTL_MINUTES * 60 * 1000);
      await client.query(
        `INSERT INTO password_reset_tokens (email, token, user_id, account_table, expires_at, used)
         VALUES ($1, $2, $3, $4, $5, false)`,
        [match.email.toLowerCase(), token, match.id, match.table, expiresAt],
      );

      baseUrl = resolveClientPortalEmailLinkBaseUrl(urlContext).replace(
        /\/+$/,
        '',
      );
      resetUrl = `${baseUrl}${CLIENT_RESET_PATH}?token=${token}`;
    } finally {
      client.release();
    }

    await sendClientResetEmail(match, resetUrl, baseUrl);
    return {message: GENERIC_REQUEST_MESSAGE};
  },

  async verifyResetToken(
    token: string,
  ): Promise<{valid: boolean; email?: string; error?: string}> {
    const cleanToken = (token || '').trim();
    if (!cleanToken) return {valid: false, error: 'Reset token is required.'};

    const {rows} = await pool.query<TokenRow>(
      `SELECT id, email, user_id, account_table, expires_at, used
         FROM password_reset_tokens WHERE token = $1`,
      [cleanToken],
    );
    const row = rows[0];
    const problem = tokenProblem(row);
    if (problem || !row)
      return {valid: false, error: problem ?? INVALID_LINK_MESSAGE};
    return {valid: true, email: row.email};
  },

  async resetPasswordWithToken(
    token: string,
    newPassword: string,
  ): Promise<void> {
    const cleanToken = (token || '').trim();
    if (!cleanToken) throw new BadRequestError('Reset token is required.');

    const strength = validatePasswordStrength(newPassword);
    if (!strength.isValid) throw new BadRequestError(strength.errors.join(' '));

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const {rows} = await client.query<TokenRow>(
        `SELECT id, email, user_id, account_table, expires_at, used
           FROM password_reset_tokens WHERE token = $1 FOR UPDATE`,
        [cleanToken],
      );
      const row = rows[0];
      const problem = tokenProblem(row);
      if (
        problem ||
        !row?.user_id ||
        !isClientResetAccountTable(row.account_table)
      ) {
        throw new BadRequestError(problem ?? INVALID_LINK_MESSAGE);
      }

      const passwordHash = await hash(newPassword);
      // Only the account the link was issued for. A new hash also ends its open sessions
      // (the session token carries a password version).
      const updated =
        row.account_table === 'lab_portal_users'
          ? await client.query(
              `UPDATE lab_portal_users
                  SET password_hash = $1, must_change_password = false, updated_at = NOW()
                WHERE id = $2`,
              [passwordHash, row.user_id],
            )
          : await client.query(
              `UPDATE client_portals SET password_hash = $1, updated_at = NOW() WHERE id = $2`,
              [passwordHash, row.user_id],
            );
      if (!updated.rowCount) throw new BadRequestError(INVALID_LINK_MESSAGE);

      await client.query(
        `UPDATE password_reset_tokens SET used = true
          WHERE id = $1
             OR (lower(email) = lower($2) AND used = false AND account_table = ANY($3::text[]))`,
        [row.id, row.email, [...CLIENT_RESET_ACCOUNT_TABLES]],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  },
};
