import crypto from 'node:crypto';
import * as argon2 from 'argon2';
import jwt from 'jsonwebtoken';
import nodemailer from 'nodemailer';
import type { PoolClient } from 'pg';

import { env } from '@/config/env.js';
import { pool } from '@/db/pool.js';
import { ConflictError, NotFoundError, ValidationError } from '@/http/errors.js';
import { labPortalService } from '@/modules/lab_portal/lab_portal.service.js';
import { buildClientPortalLoginUrl, type PortalUrlContext } from '@/utils/portalUrl.js';

// Mail transporter configured with Zoho SMTP settings
const transporter = nodemailer.createTransport({
  host: process.env['SYSTEM_HOST'] || 'smtp.zoho.in',
  port: parseInt(process.env['SYSTEM_PORT'] || '465', 10),
  secure: process.env['SYSTEM_SECURE'] !== 'false',
  auth: {
    user: process.env['SYSTEM_EMAIL'],
    pass: process.env['SYSTEM_APP_PASSWORD'],
  },
});

export interface ClientPortalInput {
  lab_id?: string | undefined;
  username: string;
  email?: string | undefined;
  password?: string | undefined;
  role?: string | undefined;
  status: 'ACTIVE' | 'INACTIVE';
  sendEmail?: boolean | undefined;
}

/**
 * Turns a unique-key violation on `lab_portal_users` into a 409. The pre-checks
 * cover the normal case; this covers two requests racing past them (the table is
 * UNIQUE on lab_id and on username), which would otherwise surface as a 500.
 */
function toConflictError(err: unknown, username: string): unknown {
  const pgErr = err as { code?: string; constraint?: string } | null;
  if (pgErr?.code !== '23505') return err;
  if (pgErr.constraint?.includes('lab_id')) {
    return new ConflictError('A Client Portal already exists for this lab.');
  }
  return new ConflictError(`Username "${username}" is already taken. Please choose another.`);
}

function buildClientLoginUrl(portalToken: string, urlContext?: PortalUrlContext): string {
  return buildClientPortalLoginUrl(portalToken, urlContext);
}

async function sendPortalInvitationEmail(params: {
  toEmail: string;
  role: string;
  password?: string | undefined;
  portalToken: string;
  isResend?: boolean | undefined;
  urlContext?: PortalUrlContext | undefined;
}) {
  const { toEmail, role, password, portalToken, isResend, urlContext } = params;
  const sysEmail = process.env['SYSTEM_EMAIL'];
  const sysPass = process.env['SYSTEM_APP_PASSWORD'];

  if (!sysEmail || !sysPass) {
    console.log(`[EMAIL] Zoho SMTP not configured, skipping email to ${toEmail}`);
    return;
  }

  const loginUrl = buildClientLoginUrl(portalToken, urlContext);
  const subject = isResend
    ? 'Reminder: Your Client Portal Login Link & Credentials'
    : 'Your Unique Client Portal Login Link & Access Details';

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
      <div style="background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%); padding: 32px 28px; text-align: center;">
        <span style="display: inline-block; padding: 6px 14px; background: rgba(56, 189, 248, 0.15); border: 1px solid rgba(56, 189, 248, 0.4); border-radius: 9999px; color: #38bdf8; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 12px;">
          Client Portal Access
        </span>
        <h1 style="color: #ffffff; font-size: 22px; font-weight: 700; margin: 0; letter-spacing: -0.02em;">
          Dr. Narendran Healthcare
        </h1>
        <p style="color: #94a3b8; font-size: 14px; margin: 6px 0 0 0;">
          Dedicated Partner & External Client Portal
        </p>
      </div>

      <div style="padding: 28px 24px;">
        <h2 style="font-size: 18px; color: #0f172a; margin-top: 0;">Welcome!</h2>
        <p style="font-size: 14px; line-height: 1.6; color: #334155;">
          ${isResend ? 'Here is your requested unique access link and details for' : 'Your account has been created for'} the Dr. Narendran Client Portal. You have been assigned the role: <strong>${role}</strong>.
        </p>

        <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 18px 20px; margin: 24px 0;">
          <h3 style="font-size: 13px; text-transform: uppercase; color: #64748b; letter-spacing: 0.05em; margin: 0 0 12px 0;">
            Account Credentials
          </h3>
          <p style="margin: 6px 0; font-size: 14px; color: #1e293b;">
            <strong>Email / Username:</strong> <span style="font-family: monospace; background: #e2e8f0; padding: 2px 6px; border-radius: 4px;">${toEmail}</span>
          </p>
          <p style="margin: 6px 0; font-size: 14px; color: #1e293b;">
            <strong>Password:</strong> ${
              password
                ? `<span style="font-family: monospace; background: #e2e8f0; padding: 2px 6px; border-radius: 4px;">${password}</span>`
                : '<em>(Your existing password remains active)</em>'
            }
          </p>
          <p style="margin: 6px 0; font-size: 14px; color: #1e293b;">
            <strong>Portal Role:</strong> <span style="color: #0284c7; font-weight: 600;">${role}</span>
          </p>
        </div>

        <div style="text-align: center; margin: 30px 0;">
          <a href="${loginUrl}" style="display: inline-block; background: #0284c7; color: #ffffff; text-decoration: none; font-size: 15px; font-weight: 600; padding: 13px 32px; border-radius: 8px; box-shadow: 0 4px 6px -1px rgba(2, 132, 199, 0.25);">
            Access Your Client Portal &rarr;
          </a>
        </div>

        <p style="font-size: 13px; color: #64748b; line-height: 1.5; margin-top: 24px;">
          Or copy and paste this unique link into your browser:<br/>
          <a href="${loginUrl}" style="color: #0284c7; word-break: break-all;">${loginUrl}</a>
        </p>

        <div style="border-top: 1px solid #f1f5f9; margin-top: 24px; padding-top: 16px;">
          <p style="font-size: 12px; color: #94a3b8; margin: 0; line-height: 1.5;">
            <strong>Security Notice:</strong> This client login portal is strictly reserved for authorized client and partner access. For administrative staff, please use the separate Admin Portal.
          </p>
        </div>
      </div>

      <div style="background: #f8fafc; border-top: 1px solid #e2e8f0; padding: 14px 24px; text-align: center; font-size: 12px; color: #94a3b8;">
        &copy; ${new Date().getFullYear()} Dr. Narendran Hospital System. All rights reserved.
      </div>
    </div>
  `;

  try {
    await transporter.sendMail({
      from: `"Dr. Narendran Client Portal" <${sysEmail}>`,
      to: toEmail,
      subject,
      html,
    });
    console.log(`[EMAIL] Portal invite link successfully sent to ${toEmail}`);
  } catch (err) {
    console.error(`[EMAIL ERROR] Failed to send portal email to ${toEmail}:`, err);
  }
}

/**
 * Copies client-portal accounts created before the switch away from `admin_users`
 * (rows that carry a `portal_token`) into `client_portals`, keeping their id,
 * password hash, status and portal token. Existing credentials, invitation links and
 * already-issued portal sessions (whose JWT carries the id) therefore keep working.
 * Administrator / system roles are never copied. Idempotent: rows already present
 * (same id, username or token) are skipped.
 */
export const LEGACY_CLIENT_PORTAL_COPY_SQL = `
  INSERT INTO client_portals (id, username, password_hash, role, status, portal_token, created_at, updated_at)
  SELECT CASE
           WHEN au.id::text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             THEN au.id::text::uuid
           ELSE gen_random_uuid()
         END,
         au.username,
         COALESCE(au.password_hash, ''),
         COALESCE(NULLIF(TRIM(au.role), ''), 'Client'),
         COALESCE(NULLIF(UPPER(TRIM(au.status::text)), ''), 'ACTIVE'),
         au.portal_token,
         now(),
         now()
  FROM admin_users au
  LEFT JOIN rbac_roles r ON LOWER(r.name) = LOWER(au.role)
  WHERE au.portal_token IS NOT NULL
    AND au.username IS NOT NULL
    AND UPPER(COALESCE(au.role, '')) NOT IN ('SUPER_ADMIN', 'SUPER ADMIN', 'SYSTEM ADMINISTRATOR')
    AND COALESCE(r.is_system_role, false) = false
  ON CONFLICT DO NOTHING
`;

let clientPortalsReady: Promise<void> | null = null;

async function ensureClientPortalsTable(): Promise<void> {
  if (!clientPortalsReady) {
    clientPortalsReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS client_portals (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          username TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL DEFAULT '',
          role TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          portal_token TEXT UNIQUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      try {
        await pool.query(LEGACY_CLIENT_PORTAL_COPY_SQL);
      } catch (err) {
        // admin_users / portal_token may not exist on fresh installs: nothing to carry over.
        console.warn('[client_portals] legacy account copy skipped:', (err as Error).message);
      }
    })().catch((err) => {
      clientPortalsReady = null; // retry on the next call
      throw err;
    });
  }
  return clientPortalsReady;
}

async function updateLegacyAccount(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  id: string,
  data: ClientPortalInput,
  loginName: string,
) {
  const params: unknown[] = [loginName, data.status, id];
  let setPassword = '';
  if (data.password) {
    params.push(await argon2.hash(data.password));
    setPassword = ', password_hash = $4';
  }
  const { rows } = await client.query(
    `UPDATE client_portals
     SET username = $1, status = $2${setPassword}, updated_at = now()
     WHERE id = $3
     RETURNING id, username, role, status, created_at`,
    params,
  );
  return rows[0] ?? null;
}

/**
 * Permanently retires the `admin_users` row a legacy client-portal account was
 * copied from (matched by the preserved id or portal token).
 *
 * Clearing `portal_token` removes it from the legacy copy for good: the copy only
 * selects rows with a token, so a deleted account can never come back. The row is
 * also set INACTIVE (inside a savepoint, so a schema without that status value
 * cannot undo the token retirement). Runs inside the caller's transaction.
 */
async function retireLegacySourceAccount(
  client: PoolClient,
  copiedId: string,
  portalToken: string | null,
) {
  const { rows: tableRows } = await client.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'admin_users' AND column_name = 'portal_token'`,
  );
  if (tableRows.length === 0) return; // no legacy source on this install

  const match = `(id::text = $1 OR ($2::text IS NOT NULL AND portal_token = $2::text))`;
  await client.query(`UPDATE admin_users SET portal_token = NULL WHERE ${match}`, [copiedId, portalToken]);

  await client.query('SAVEPOINT retire_legacy_status');
  try {
    await client.query(`UPDATE admin_users SET status = 'INACTIVE' WHERE ${match}`, [copiedId, portalToken]);
    await client.query('RELEASE SAVEPOINT retire_legacy_status');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT retire_legacy_status');
  }
}

export const clientPortalsService = {
  async getAll(urlContext?: PortalUrlContext) {
    await ensureClientPortalsTable();
    const client = await pool.connect();
    try {
      const { rows } = await client.query(`
        SELECT u.id,
               u.lab_id,
               l.name AS lab_name,
               u.username,
               u.email,
               'Lab Admin' AS role,
               u.status,
               u.must_change_password,
               u.last_login_at,
               u.created_at
        FROM lab_portal_users u
        INNER JOIN labs l ON u.lab_id = l.id
        ORDER BY u.created_at DESC
      `);
      // Legacy client-portal accounts (not linked to a lab) stay visible and manageable.
      const { rows: legacyRows } = await client.query(`
        SELECT cp.id,
               NULL::uuid AS lab_id,
               NULL::text AS lab_name,
               cp.username,
               cp.username AS email,
               cp.role,
               cp.status,
               false AS must_change_password,
               NULL::timestamptz AS last_login_at,
               cp.created_at,
               true AS legacy
        FROM client_portals cp
        WHERE NOT EXISTS (SELECT 1 FROM lab_portal_users u WHERE u.id = cp.id)
        ORDER BY cp.created_at DESC
      `);
      const loginUrl = buildClientPortalLoginUrl(undefined, urlContext);
      return [...rows, ...legacyRows].map((r) => ({
        ...r,
        login_url: loginUrl,
      }));
    } finally {
      client.release();
    }
  },

  async getAvailableLabs() {
    const client = await pool.connect();
    try {
      const { rows } = await client.query(`
        SELECT l.id, l.name, l.email, l.phone, l.status
        FROM labs l
        LEFT JOIN lab_portal_users u ON u.lab_id = l.id
        WHERE u.id IS NULL
        ORDER BY l.name ASC
      `);
      return rows;
    } finally {
      client.release();
    }
  },

  async create(data: ClientPortalInput, urlContext?: PortalUrlContext) {
    if (!data.lab_id) {
      throw new ValidationError('Please select an existing Linked Lab for this Client Portal.');
    }
    if (!data.password) {
      throw new ValidationError('Password is required when creating a Client Portal account.');
    }

    const email = (data.email || data.username).trim().toLowerCase();
    let result: Awaited<ReturnType<typeof labPortalService.createPortalAccount>>;
    try {
      // Rejects a lab that already has a portal and a username already in use.
      result = await labPortalService.createPortalAccount(
        data.lab_id,
        {
          username: data.username.trim(),
          email,
          password: data.password,
          status: data.status,
          sendEmail: data.sendEmail ?? true,
          ...(urlContext?.portalBaseUrl ? { portalBaseUrl: urlContext.portalBaseUrl } : {}),
        },
        urlContext,
      );
    } catch (err) {
      throw toConflictError(err, data.username.trim());
    }

    return {
      ...result.account,
      role: 'Lab Admin',
      login_url: result.login_url,
    };
  },

  async update(id: string, data: ClientPortalInput, urlContext?: PortalUrlContext) {
    await ensureClientPortalsTable();
    const client = await pool.connect();
    try {
      const cleanUsername = data.username.trim().toLowerCase();
      const cleanEmail = (data.email || data.username).trim().toLowerCase();
      if (data.password && data.password.length < 6) {
        throw new ValidationError('Password must be at least 6 characters.');
      }
      const { rows: taken } = await client.query(
        'SELECT id FROM lab_portal_users WHERE LOWER(username) = $1 AND id <> $2',
        [cleanUsername, id],
      );
      if (taken.length > 0) {
        throw new ConflictError(`Username "${data.username.trim()}" is already taken. Please choose another.`);
      }
      let query: string;
      let params: unknown[];

      if (data.password) {
        const passwordHash = await argon2.hash(data.password);
        query = `
          UPDATE lab_portal_users
          SET username = $1, email = $2, password_hash = $3, status = $4, must_change_password = true, updated_at = now()
          WHERE id = $5
          RETURNING id, lab_id, username, email, status, must_change_password, created_at
        `;
        params = [cleanUsername, cleanEmail, passwordHash, data.status, id];
      } else {
        query = `
          UPDATE lab_portal_users
          SET username = $1, email = $2, status = $3, updated_at = now()
          WHERE id = $4
          RETURNING id, lab_id, username, email, status, must_change_password, created_at
        `;
        params = [cleanUsername, cleanEmail, data.status, id];
      }

      let rows: any[];
      try {
        ({ rows } = await client.query(query, params));
      } catch (err) {
        throw toConflictError(err, data.username.trim());
      }
      if (rows.length === 0) {
        let legacy;
        try {
          legacy = await updateLegacyAccount(client, id, data, cleanEmail);
        } catch (err) {
          throw toConflictError(err, cleanEmail);
        }
        if (!legacy) throw new NotFoundError('Client portal record');
        return {
          ...legacy,
          lab_id: null,
          lab_name: '',
          email: legacy.username,
          legacy: true,
          login_url: buildClientPortalLoginUrl(undefined, urlContext),
        };
      }

      const { rows: labRows } = await client.query(`SELECT name FROM labs WHERE id = $1`, [rows[0].lab_id]);
      return {
        ...rows[0],
        lab_name: labRows[0]?.name || '',
        role: 'Lab Admin',
        login_url: buildClientPortalLoginUrl(undefined, urlContext),
      };
    } finally {
      client.release();
    }
  },

  async delete(id: string) {
    await ensureClientPortalsTable();
    const client = await pool.connect();
    try {
      const labRes = await client.query(`DELETE FROM lab_portal_users WHERE id = $1 RETURNING id`, [id]);
      if ((labRes.rowCount ?? 0) > 0) return true;

      // Legacy account: delete the copy AND retire its admin_users source in one
      // transaction. Otherwise LEGACY_CLIENT_PORTAL_COPY_SQL (which copies every
      // admin_users row that still has a portal_token) would bring it back, with its
      // old status, password and invitation link, on the next startup / first use.
      await client.query('BEGIN');
      try {
        const res = await client.query(
          `DELETE FROM client_portals WHERE id = $1 RETURNING id, portal_token`,
          [id],
        );
        if (res.rowCount === 0) {
          throw new NotFoundError('Client portal record');
        }
        await retireLegacySourceAccount(client, String(res.rows[0].id), res.rows[0].portal_token ?? null);
        await client.query('COMMIT');
        return true;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    } finally {
      client.release();
    }
  },

  async resetPassword(
    id: string,
    input: { newPassword: string; sendEmail?: boolean | undefined; portalBaseUrl?: string | undefined },
    urlContext?: PortalUrlContext,
  ) {
    if (!input.newPassword || input.newPassword.length < 6) {
      throw new ValidationError('New password must be at least 6 characters.');
    }

    const { rows } = await pool.query(
      'SELECT id, lab_id FROM lab_portal_users WHERE id = $1',
      [id],
    );
    if (rows.length > 0) {
      return labPortalService.resetPortalPassword(
        rows[0].lab_id,
        {
          newPassword: input.newPassword,
          ...(input.sendEmail !== undefined ? { sendEmail: input.sendEmail } : {}),
          ...(input.portalBaseUrl ? { portalBaseUrl: input.portalBaseUrl } : {}),
        },
        urlContext,
      );
    }

    await ensureClientPortalsTable();
    const passwordHash = await argon2.hash(input.newPassword);
    const { rows: legacyRows } = await pool.query(
      `UPDATE client_portals
       SET password_hash = $1, portal_token = COALESCE(portal_token, $3), updated_at = now()
       WHERE id = $2
       RETURNING id, username, role, portal_token`,
      [passwordHash, id, crypto.randomBytes(24).toString('hex')],
    );
    if (legacyRows.length === 0) {
      throw new NotFoundError('Client portal record');
    }

    const legacy = legacyRows[0];
    if (input.sendEmail !== false) {
      await sendPortalInvitationEmail({
        toEmail: legacy.username,
        role: legacy.role,
        password: input.newPassword,
        portalToken: legacy.portal_token,
        isResend: true,
        urlContext: {
          ...urlContext,
          portalBaseUrl: input.portalBaseUrl || urlContext?.portalBaseUrl,
        },
      });
    }
    return { success: true, message: 'Password reset successfully.' };
  },

  async resendInvite(id: string, urlContext?: PortalUrlContext) {
    // Single pooled queries only: no connection is held while awaiting
    // labPortalService, which acquires its own (holding one here could exhaust the
    // pool under concurrent resends).
    const { rows } = await pool.query(
      `SELECT u.id, u.lab_id, u.email, u.username
       FROM lab_portal_users u
       WHERE u.id = $1`,
      [id],
    );

    if (rows.length > 0) {
      const record = rows[0];
      await labPortalService.resendPortalInvite(record.lab_id, urlContext);
      return {
        success: true,
        email: record.email,
        username: record.username,
        role: 'Lab Admin',
        login_url: buildClientPortalLoginUrl(undefined, urlContext),
      };
    }

    // Legacy (not lab-linked) client-portal account: re-send its own invitation link.
    await ensureClientPortalsTable();
    const { rows: legacyRows } = await pool.query(
      `UPDATE client_portals
       SET portal_token = COALESCE(portal_token, $2), updated_at = now()
       WHERE id = $1
       RETURNING id, username, role, portal_token`,
      [id, crypto.randomBytes(24).toString('hex')],
    );
    if (legacyRows.length === 0) {
      throw new NotFoundError('Client portal record');
    }
    const legacy = legacyRows[0];
    await sendPortalInvitationEmail({
      toEmail: legacy.username,
      role: legacy.role,
      portalToken: legacy.portal_token,
      isResend: true,
      urlContext,
    });
    return {
      success: true,
      email: legacy.username,
      username: legacy.username,
      role: legacy.role,
      login_url: buildClientPortalLoginUrl(legacy.portal_token, urlContext),
    };
  },

  async verifyPortalToken(token: string) {
    await ensureClientPortalsTable();
    const client = await pool.connect();
    try {
      const { rows } = await client.query(
        `SELECT cp.id, cp.username as email, cp.role, cp.status, r.is_system_role
         FROM client_portals cp
         LEFT JOIN rbac_roles r ON cp.role = r.name
         WHERE cp.portal_token = $1`,
        [token]
      );

      if (rows.length === 0) {
        return { valid: false, error: 'Invalid or expired Client Portal link' };
      }

      const user = rows[0];
      if (user.status !== 'ACTIVE') {
        return { valid: false, error: 'This client portal account is inactive. Please contact support.' };
      }

      if (user.role === 'SUPER_ADMIN' || user.is_system_role === true) {
        return { valid: false, error: 'This link is not valid for client portal access.' };
      }

      return {
        valid: true,
        email: user.email,
        role: user.role,
      };
    } finally {
      client.release();
    }
  },

  async clientLogin(params: { username?: string | undefined; passwordPlain: string; portalToken?: string | undefined }) {
    await ensureClientPortalsTable();
    const { username, passwordPlain, portalToken } = params;
    const client = await pool.connect();
    try {
      let query: string;
      let queryParams: unknown[];

      if (portalToken && (!username || username.trim() === '')) {
        query = `
          SELECT cp.id, cp.username, cp.password_hash, cp.role, cp.status, cp.portal_token, r.is_system_role
          FROM client_portals cp
          LEFT JOIN rbac_roles r ON cp.role = r.name
          WHERE cp.portal_token = $1
        `;
        queryParams = [portalToken];
      } else {
        query = `
          SELECT cp.id, cp.username, cp.password_hash, cp.role, cp.status, cp.portal_token, r.is_system_role
          FROM client_portals cp
          LEFT JOIN rbac_roles r ON cp.role = r.name
          WHERE lower(cp.username) = lower($1)
        `;
        queryParams = [username];
      }

      const { rows } = await client.query(query, queryParams);

      if (rows.length === 0) {
        throw new Error('Invalid email or password');
      }

      const user = rows[0];

      if (user.status !== 'ACTIVE') {
        throw new Error('Your portal account is currently inactive. Please contact your administrator.');
      }

      if (user.role === 'SUPER_ADMIN' || user.is_system_role === true) {
        throw new Error('This account is an Administrator. Please log in using the Admin Portal.');
      }

      const isValid = await argon2.verify(user.password_hash, passwordPlain);
      if (!isValid) {
        throw new Error('Invalid email or password');
      }

      const token = jwt.sign(
        {
          id: user.id,
          role: user.role,
          email: user.username,
          isClientPortal: true,
        },
        env.JWT_SECRET,
        { expiresIn: env.JWT_EXPIRES_IN as any }
      );

      return {
        token,
        role: user.role,
        email: user.username,
        portal_token: user.portal_token,
      };
    } finally {
      client.release();
    }
  },
};
