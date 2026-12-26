import path from 'node:path';

import { pool } from '@/db/pool.js';
import { s3Service } from '@/modules/s3/s3.service.js';
import { signStoredUrl, storageKeyFromUrl } from '@/modules/s3/signStoredUrl.js';

/** Where uploaded logos are stored (see uploadLogo). */
const LOGO_KEY_PREFIX = 'branding/';

/**
 * A link the (signed-out) login pages can load the logo from, or '' for the default logo.
 *
 * A logo in our storage gets a short-lived signed link, but only from the branding
 * folder: logo_url can also be set by hand (PUT /settings/profile), and this endpoint
 * is public, so it must never sign some other stored file (a lab report, say).
 * An outside https image is returned as it is.
 */
export async function publicLogoDisplayUrl(stored: string): Promise<string> {
  const url = stored.trim();
  if (!url) return '';
  if (url.toLowerCase().startsWith('data:image/')) return url;
  const key = storageKeyFromUrl(url);
  if (key) {
    if (!key.startsWith(LOGO_KEY_PREFIX) || key.includes('..')) return '';
    const signed = await signStoredUrl(url);
    return signed && signed !== url ? signed : '';
  }
  return url.toLowerCase().startsWith('https://') ? url : '';
}

export class SettingsService {
  async getPublicBranding() {
    const client = await pool.connect();
    try {
      const settingsRes = await client.query(
        "SELECT key, value FROM app_settings WHERE key IN ('first_name', 'last_name', 'admin_full_name', 'logo_url')",
      );
      const settingsMap: Record<string, string> = {};
      for (const row of settingsRes.rows) {
        settingsMap[row.key] = row.value;
      }
      const logoUrl = settingsMap['logo_url'] || '';
      return {
        firstName: settingsMap['first_name'] || '',
        lastName: settingsMap['last_name'] || '',
        fullName: settingsMap['admin_full_name'] || '',
        logoUrl,
        // The login pages have no session, so they cannot load the logo through the
        // authenticated image proxy: they get a short-lived link instead.
        logoDisplayUrl: await publicLogoDisplayUrl(logoUrl),
      };
    } finally {
      client.release();
    }
  }

  async getSettings(userId?: string) {
    const client = await pool.connect();

    try {
      // 1. Fetch system-wide branding & settings from app_settings
      const settingsRes = await client.query('SELECT key, value FROM app_settings');
      const settingsMap: Record<string, string> = {};
      for (const row of settingsRes.rows) {
        settingsMap[row.key] = row.value;
      }

      let firstName = settingsMap['first_name'] || '';
      let lastName = settingsMap['last_name'] || '';
      let email = settingsMap['admin_email'] || '';
      let role = settingsMap['admin_role'] || 'SUPER_ADMIN';
      // The logo is the hospital's, the one active in Settings (app_settings.logo_url):
      // the same in the side navigation, the login pages and everywhere else. A logo
      // saved on a user's own row (admin_users / user_accounts / master_admin_users
      // .logo_url) is not used: it went stale whenever another user changed the logo.
      const logoUrl = settingsMap['logo_url'] || '';

      // 2. If userId is provided, look up specific user profile to override or supplement
      if (userId) {
        // Check admin_users
        try {
          const { rows } = await client.query(
            `SELECT id, username, role, name, first_name, last_name, logo_url 
             FROM admin_users WHERE id = $1`,
            [userId],
          );
          if (rows.length > 0) {
            const u = rows[0];
            email = u.username || email;
            role = u.role || role;
            if (u.first_name) firstName = u.first_name;
            if (u.last_name) lastName = u.last_name;
            if (!firstName && !lastName && u.name) {
              const parts = u.name.trim().split(/\s+/);
              firstName = parts[0] || '';
              lastName = parts.slice(1).join(' ') || '';
            }
          }
        } catch (_err) {
          // ignore
        }

        // Check user_accounts if not found or empty
        if (!firstName && !lastName) {
          try {
            const { rows } = await client.query(
              `SELECT id, username, role, first_name, last_name, logo_url 
               FROM user_accounts WHERE id = $1`,
              [userId],
            );
            if (rows.length > 0) {
              const u = rows[0];
              email = u.username || email;
              role = u.role || role;
              if (u.first_name) firstName = u.first_name;
              if (u.last_name) lastName = u.last_name;
            }
          } catch (_err) {
            // ignore
          }
        }

        // Check master_admin_users if still not found
        if (!firstName && !lastName) {
          try {
            const { rows } = await client.query(
              `SELECT id, email, name, role, first_name, last_name, logo_url 
               FROM master_admin_users WHERE id = $1`,
              [userId],
            );
            if (rows.length > 0) {
              const u = rows[0];
              email = u.email || email;
              role = u.role || role;
              if (u.first_name) firstName = u.first_name;
              if (u.last_name) lastName = u.last_name;
              if (!firstName && !lastName && u.name) {
                const parts = u.name.trim().split(/\s+/);
                firstName = parts[0] || '';
                lastName = parts.slice(1).join(' ') || '';
              }
            }
          } catch (_err) {
            // ignore
          }
        }
      }

      // Default fallback if fields are empty
      if (!firstName && !lastName) {
        firstName = 'System';
        lastName = 'Administrator';
      }

      const fullName = [firstName, lastName].filter(Boolean).join(' ');

      return {
        firstName,
        lastName,
        fullName,
        email: email || 'adminweb123@gmail.com',
        role,
        logoUrl: logoUrl || '',
      };
    } finally {
      client.release();
    }
  }

  async updateProfile(
    userId: string | undefined,
    data: { firstName: string; lastName: string; logoUrl?: string | undefined },
  ) {
    const client = await pool.connect();

    try {
      const cleanFirst = (data.firstName || '').trim();
      const cleanLast = (data.lastName || '').trim();
      const fullName = [cleanFirst, cleanLast].filter(Boolean).join(' ');

      // 1. Update app_settings
      await client.query(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('first_name', $1, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [cleanFirst],
      );

      await client.query(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('last_name', $1, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [cleanLast],
      );

      await client.query(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('admin_full_name', $1, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [fullName],
      );

      // 2. Update logoUrl if provided
      if (data.logoUrl !== undefined) {
        const cleanLogo = data.logoUrl.trim();
        if (cleanLogo === '') {
          await client.query(`DELETE FROM app_settings WHERE key = 'logo_url'`);
          if (userId) {
            try {
              await client.query(
                `UPDATE admin_users SET logo_url = NULL, updated_at = NOW() WHERE id = $1`,
                [userId],
              );
            } catch (_err) {}
            try {
              await client.query(
                `UPDATE master_admin_users SET logo_url = NULL, updated_at = NOW() WHERE id = $1`,
                [userId],
              );
            } catch (_err) {}
            try {
              await client.query(
                `UPDATE user_accounts SET logo_url = NULL, updated_at = NOW() WHERE id = $1`,
                [userId],
              );
            } catch (_err) {}
          }
        } else {
          await client.query(
            `INSERT INTO app_settings (key, value, updated_at)
             VALUES ('logo_url', $1, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
            [cleanLogo],
          );
          if (userId) {
            try {
              await client.query(
                `UPDATE admin_users SET logo_url = $1, updated_at = NOW() WHERE id = $2`,
                [cleanLogo, userId],
              );
            } catch (_err) {}
            try {
              await client.query(
                `UPDATE master_admin_users SET logo_url = $1, updated_at = NOW() WHERE id = $2`,
                [cleanLogo, userId],
              );
            } catch (_err) {}
            try {
              await client.query(
                `UPDATE user_accounts SET logo_url = $1, updated_at = NOW() WHERE id = $2`,
                [cleanLogo, userId],
              );
            } catch (_err) {}
          }
        }
      }

      // 3. Update user record across possible tables
      if (userId) {
        try {
          await client.query(
            `UPDATE admin_users 
             SET first_name = $1, last_name = $2, name = $3, updated_at = NOW() 
             WHERE id = $4`,
            [cleanFirst, cleanLast, fullName, userId],
          );
        } catch (_err) {}

        try {
          await client.query(
            `UPDATE master_admin_users 
             SET first_name = $1, last_name = $2, name = $3, updated_at = NOW() 
             WHERE id = $4`,
            [cleanFirst, cleanLast, fullName, userId],
          );
        } catch (_err) {}

        try {
          await client.query(
            `UPDATE user_accounts 
             SET first_name = $1, last_name = $2, updated_at = NOW() 
             WHERE id = $3`,
            [cleanFirst, cleanLast, userId],
          );
        } catch (_err) {}
      }

      return {
        firstName: cleanFirst,
        lastName: cleanLast,
        fullName,
        logoUrl: data.logoUrl !== undefined ? data.logoUrl.trim() : undefined,
        message: 'Profile updated successfully',
      };
    } finally {
      client.release();
    }
  }

  async deleteLogo(userId?: string) {
    const client = await pool.connect();
    try {
      await client.query(`DELETE FROM app_settings WHERE key = 'logo_url'`);
      if (userId) {
        try {
          await client.query(
            `UPDATE admin_users SET logo_url = NULL, updated_at = NOW() WHERE id = $1`,
            [userId],
          );
        } catch (_err) {}
        try {
          await client.query(
            `UPDATE master_admin_users SET logo_url = NULL, updated_at = NOW() WHERE id = $1`,
            [userId],
          );
        } catch (_err) {}
        try {
          await client.query(
            `UPDATE user_accounts SET logo_url = NULL, updated_at = NOW() WHERE id = $1`,
            [userId],
          );
        } catch (_err) {}
      }
      return {
        logoUrl: '',
        message: 'Logo reset to default system logo successfully',
      };
    } finally {
      client.release();
    }
  }

  async uploadLogo(
    userId: string | undefined,
    buffer: Buffer,
    originalName: string,
    mimeType: string,
  ) {

    // 1. Generate unique S3 storage key
    const ext = path.extname(originalName) || '.png';
    const sanitizedBase = path.basename(originalName, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    const key = `branding/logos/logo-${Date.now()}-${sanitizedBase}${ext}`;

    // 2. Upload to AWS S3 bucket via S3Service
    const uploadResult = await s3Service.uploadBuffer(key, buffer, mimeType);
    const logoUrl = uploadResult.fileUrl;

    // 3. Persist logo_url in app_settings table
    const client = await pool.connect();
    try {
      await client.query(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('logo_url', $1, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [logoUrl],
      );

      // Also update user record if userId is known
      if (userId) {
        try {
          await client.query(
            `UPDATE admin_users SET logo_url = $1, updated_at = NOW() WHERE id = $2`,
            [logoUrl, userId],
          );
        } catch (_err) {}

        try {
          await client.query(
            `UPDATE master_admin_users SET logo_url = $1, updated_at = NOW() WHERE id = $2`,
            [logoUrl, userId],
          );
        } catch (_err) {}

        try {
          await client.query(
            `UPDATE user_accounts SET logo_url = $1, updated_at = NOW() WHERE id = $2`,
            [logoUrl, userId],
          );
        } catch (_err) {}
      }
    } finally {
      client.release();
    }

    return {
      logoUrl,
      key: uploadResult.key,
      message: 'Logo uploaded and stored in S3 bucket successfully',
    };
  }

}

export const settingsService = new SettingsService();

