/* eslint-disable */
// @ts-nocheck
import {pool} from '@/db/pool.js';
import {getTenantPool} from '@/db/tenant-pool.js';
import {env} from '@/config/env.js';
import {BadRequestError, ConflictError, NotFoundError} from '@/http/errors.js';
import pg from 'pg';
import * as pgMigrate from 'node-pg-migrate';
import crypto from 'crypto';
import {
  generatePasswordResetEmailHtml,
  generatePasswordResetEmailText,
} from '@/templates/passwordResetEmail.js';
import { type PortalUrlContext, resolveAppBaseUrl } from '@/utils/portalUrl.js';

let masterTablesEnsured = false;

export async function ensureMasterTables(client?: any): Promise<void> {
  if (masterTablesEnsured) return;
  const dbClient = client || (await pool.connect());
  const shouldRelease = !client;
  try {
    await dbClient.query(`
      CREATE TABLE IF NOT EXISTS tenants (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_code varchar(50) NOT NULL UNIQUE,
        tenant_name varchar(255) NOT NULL,
        database_name varchar(255) NOT NULL UNIQUE,
        status varchar(50) NOT NULL DEFAULT 'ACTIVE',
        created_at timestamp with time zone NOT NULL DEFAULT current_timestamp,
        updated_at timestamp with time zone NOT NULL DEFAULT current_timestamp
      );

      CREATE TABLE IF NOT EXISTS tenant_admin_master_login (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid REFERENCES tenants(id) ON DELETE CASCADE,
        name varchar(255) DEFAULT 'Admin',
        username varchar(255) NOT NULL UNIQUE,
        password_hash text NOT NULL,
        phone varchar(50),
        role varchar(50) NOT NULL DEFAULT 'SUPER_ADMIN',
        status varchar(50) NOT NULL DEFAULT 'ACTIVE',
        created_at timestamp with time zone NOT NULL DEFAULT current_timestamp,
        updated_at timestamp with time zone NOT NULL DEFAULT current_timestamp
      );

      ALTER TABLE tenant_admin_master_login ADD COLUMN IF NOT EXISTS name varchar(255) DEFAULT 'Admin';

      CREATE TABLE IF NOT EXISTS master_admin_users (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name varchar(255) NOT NULL,
        email varchar(255) NOT NULL UNIQUE,
        password_hash text NOT NULL,
        role varchar(50) NOT NULL DEFAULT 'Super Admin',
        status varchar(50) NOT NULL DEFAULT 'ACTIVE',
        reset_token varchar(255),
        reset_token_expires_at timestamp with time zone,
        created_at timestamp with time zone NOT NULL DEFAULT current_timestamp,
        updated_at timestamp with time zone NOT NULL DEFAULT current_timestamp
      );
    `);

    // Check if master_admin_users has any users; if not, seed default admin
    const countRes = await dbClient.query('SELECT COUNT(*) as count FROM master_admin_users');
    if (parseInt(countRes.rows[0]?.count || '0', 10) === 0) {
      const { hash } = await import('argon2');
      const pwdHash = await hash('admin');
      await dbClient.query(`
        INSERT INTO master_admin_users (name, email, password_hash, role, status)
        VALUES 
          ('Master Admin', 'master@drnarendran.com', $1, 'Super Admin', 'ACTIVE'),
          ('Admin', 'admin', $1, 'Super Admin', 'ACTIVE')
        ON CONFLICT DO NOTHING
      `, [pwdHash]);
    }
    masterTablesEnsured = true;
  } catch (err) {
    console.error('Error auto-creating master tables:', err);
  } finally {
    if (shouldRelease) {
      dbClient.release();
    }
  }
}

export const DATABASE_NAME_REGEX = /^[a-z_][a-z0-9_]{1,62}$/;
const RESERVED_DATABASE_NAMES = new Set(['postgres', 'template0', 'template1']);

function getPrimaryDatabaseName(): string | null {
  try {
    return new URL(env.DATABASE_URL_ACTIVE).pathname.replace(/^\//, '').trim().toLowerCase() || null;
  } catch {
    return null;
  }
}

export function validateDatabaseName(databaseName: string): string {
  const cleanDbName = typeof databaseName === 'string' ? databaseName.trim() : '';
  if (!DATABASE_NAME_REGEX.test(cleanDbName)) {
    throw new BadRequestError(
      'Invalid database name. Must be 2-63 characters matching ^[a-z_][a-z0-9_]{1,62}$.',
    );
  }
  const primaryDb = getPrimaryDatabaseName();
  if (RESERVED_DATABASE_NAMES.has(cleanDbName) || (primaryDb && cleanDbName === primaryDb)) {
    throw new BadRequestError(
      `Database name "${cleanDbName}" is protected and cannot be modified or dropped.`,
    );
  }
  return cleanDbName;
}

export class MasterService {
  /**
   * Creates a new tenant, provisions their database, and runs migrations.
   */
  async createTenant(
    tenantName: string,
    databaseName: string,
    status: 'ACTIVE' | 'INACTIVE',
  ) {
    const cleanDbName = validateDatabaseName(databaseName);
    const quotedDbName = pg.escapeIdentifier(cleanDbName);
    const cleanTenantName = tenantName.trim();

    // 1. Generate unique tenant code
    const randomHex = crypto.randomBytes(3).toString('hex').toUpperCase(); // e.g., 'A1B2C3'
    const tenantCode = `T-${randomHex}`;

    console.log(
      `Starting tenant provisioning for: ${cleanTenantName} (${tenantCode}, ${cleanDbName})`,
    );

    const client = await pool.connect();
    let tenantId: number;

    try {
      await ensureMasterTables(client);

      // 1. Check if database name already exists in tenants table
      const existingTenant = await client.query(
        'SELECT id, tenant_name, database_name FROM tenants WHERE LOWER(database_name) = LOWER($1)',
        [cleanDbName],
      );
      if (existingTenant.rows.length > 0) {
        throw new ConflictError(
          `A tenant with database name "${cleanDbName}" already exists ("${existingTenant.rows[0].tenant_name}"). Please choose a unique database name.`,
        );
      }

      // 2. Check if database already exists in PostgreSQL
      const existingDb = await client.query(
        'SELECT 1 FROM pg_database WHERE datname = $1',
        [cleanDbName],
      );
      if (existingDb.rows.length > 0) {
        throw new ConflictError(
          `PostgreSQL database "${cleanDbName}" already exists on the server. Please choose a different database name.`,
        );
      }

      await client.query('BEGIN');

      // 2. Insert into tenants table
      const result = await client.query(
        `INSERT INTO tenants (tenant_code, tenant_name, database_name, status)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [tenantCode, cleanTenantName, cleanDbName, status],
      );
      tenantId = result.rows[0].id;

      // 3. Create actual database (Postgres doesn't allow CREATE DATABASE inside a transaction block)
      await client.query('COMMIT');

      console.log(`Creating PostgreSQL database: ${cleanDbName}`);
      await client.query(`CREATE DATABASE ${quotedDbName}`);
    } catch (error: any) {
      try {
        await client.query('ROLLBACK');
      } catch (_rb) {}

      if (error.code === '23505') {
        if (error.constraint === 'tenants_database_name_key' || error.detail?.includes('database_name')) {
          throw new ConflictError(
            `Database name "${cleanDbName}" already exists. Please choose a different database name.`,
          );
        }
        if (error.constraint === 'tenants_tenant_code_key') {
          throw new ConflictError(`Tenant code collision generated. Please try submitting again.`);
        }
      }

      console.error(`Failed to provision tenant DB for ${cleanTenantName}:`, error);
      throw error;
    } finally {
      client.release();
    }

    // 4. Run tenant migrations programmatically
    console.log(`Running tenant schema migrations for ${cleanDbName}`);

    const masterUrl = new URL(env.DATABASE_URL_ACTIVE);
    masterUrl.pathname = `/${cleanDbName}`;
    const tenantConnectionString = masterUrl.toString();

    const tenantClient = new pg.Client({
      connectionString: tenantConnectionString,
      ssl: env.DB_SSL
        ? {rejectUnauthorized: env.DB_SSL_REJECT_UNAUTHORIZED}
        : false,
    });
    await tenantClient.connect();

    try {
      // @ts-ignore
      const migrate =
        pgMigrate.runner ||
        pgMigrate.default?.default ||
        pgMigrate.default ||
        pgMigrate;

      await migrate({
        dbClient: tenantClient,
        dir: 'migrations-tenant',
        direction: 'up',
        migrationsTable: 'pgmigrations',
        log: () => {}, // silence output
      });

      console.log(
        `Tenant migrations completed successfully for ${cleanDbName}`,
      );
    } catch (error: any) {
      console.error(
        `Failed to run tenant migrations or seed for ${cleanDbName}:`,
        error,
      );

      // Clean up orphaned tenant row and database if migrations failed
      if (tenantId) {
        try {
          const cleanupClient = await pool.connect();
          try {
            await cleanupClient.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
            await cleanupClient.query(
              `SELECT pg_terminate_backend(pg_stat_activity.pid)
               FROM pg_stat_activity
               WHERE pg_stat_activity.datname = $1 AND pid <> pg_backend_pid()`,
              [cleanDbName],
            );
            await cleanupClient.query(`DROP DATABASE IF EXISTS ${quotedDbName}`);
            console.log(`Cleaned up failed tenant database ${cleanDbName}`);
          } finally {
            cleanupClient.release();
          }
        } catch (cleanupErr) {
          console.warn(`Failed to clean up failed tenant ${cleanDbName}:`, cleanupErr);
        }
      }

      throw new Error(`Tenant database schema setup failed: ${error.message || error}`);
    } finally {
      await tenantClient.end();
    }

    return {
      tenantId,
      tenantCode,
      databaseName: cleanDbName,
    };
  }

  /**
   * Updates an existing tenant's details.
   */
  async updateTenant(
    tenantId: string,
    updates: {
      tenantName?: string | undefined;
      status?: 'ACTIVE' | 'INACTIVE' | undefined;
    },
  ) {
    const client = await pool.connect();
    try {
      const setClauses = [];
      const values: any[] = [];
      let paramCount = 1;

      if (updates.tenantName) {
        setClauses.push(`tenant_name = $${paramCount++}`);
        values.push(updates.tenantName);
      }
      if (updates.status) {
        setClauses.push(`status = $${paramCount++}`);
        values.push(updates.status);
      }

      if (setClauses.length === 0) return null;

      values.push(tenantId);
      const query = `UPDATE tenants SET ${setClauses.join(', ')} WHERE id = $${paramCount} RETURNING *`;

      const {rows} = await client.query(query, values);
      return rows[0];
    } finally {
      client.release();
    }
  }

  /**
   * Hard deletes a tenant row and drops their physical database.
   */
  async deleteTenant(tenantId: string) {
    const client = await pool.connect();
    let databaseName = '';
    let tenantName = '';

    try {
      // 1. Fetch DB name
      const {rows} = await client.query(
        'SELECT database_name, tenant_name FROM tenants WHERE id = $1',
        [tenantId],
      );
      if (rows.length === 0) {
        throw new NotFoundError('Tenant not found');
      }
      databaseName = validateDatabaseName(rows[0].database_name);
      const quotedDbName = pg.escapeIdentifier(databaseName);
      tenantName = rows[0].tenant_name;

      console.log(
        `Starting hard delete of tenant ${tenantName} (ID: ${tenantId}, DB: ${databaseName})`,
      );

      // 2. Delete the row from the Master DB (cascades to tenant_admin_master_login)
      await client.query('DELETE FROM tenants WHERE id = $1', [tenantId]);

      // 3. Drop the physical database
      // Must not be in a transaction block
      console.log(`Dropping PostgreSQL database: ${databaseName}`);

      // We must close all existing connections to the DB before dropping it.
      // In PostgreSQL we can terminate connections:
      await client.query(
        `
        SELECT pg_terminate_backend(pg_stat_activity.pid)
        FROM pg_stat_activity
        WHERE pg_stat_activity.datname = $1
          AND pid <> pg_backend_pid()
      `,
        [databaseName],
      );

      await client.query(`DROP DATABASE IF EXISTS ${quotedDbName}`);

      console.log(`Tenant ${tenantName} deleted successfully`);
      return {success: true};
    } catch (error) {
      console.error(`Failed to delete tenant ${tenantId}:`, error);
      throw error;
    } finally {
      client.release();
    }
  }

  // --- Admin Master Login Management ---

  async listTenantAdmins() {
    const client = await pool.connect();
    try {
      await ensureMasterTables(client);
      const {rows} = await client.query(`
        SELECT t.id as tenant_id, t.tenant_code, t.tenant_name, t.database_name,
               a.id as admin_id, a.name as admin_name, a.username, a.status as admin_status, a.phone, a.role as admin_role
        FROM tenants t
        LEFT JOIN tenant_admin_master_login a ON t.id = a.tenant_id
        ORDER BY t.created_at DESC
      `);
      return rows;
    } finally {
      client.release();
    }
  }

  async createTenantAdmin(
    tenantId: string,
    name: string,
    username: string,
    passwordPlain: string,
    phone?: string,
    role: string = 'SUPER_ADMIN',
    status: string = 'ACTIVE',
  ) {
    const {hash} = await import('argon2');
    const passwordHash = await hash(passwordPlain);
    const client = await pool.connect();
    try {
      // 1. Get the tenant DB name to insert into admin_users
      const {rows: tenantRows} = await client.query(
        'SELECT database_name FROM tenants WHERE id = $1',
        [tenantId],
      );
      if (tenantRows.length === 0) throw new Error('Tenant not found');
      const databaseName = tenantRows[0].database_name;

      // 2. Insert into Master DB
      const {rows} = await client.query(
        `INSERT INTO tenant_admin_master_login (tenant_id, name, username, password_hash, phone, role, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, username, status`,
        [tenantId, name, username, passwordHash, phone || null, role, status],
      );

      // 3. Sync to Tenant DB's admin_users table
      const tenantPool = getTenantPool(databaseName);
      const tenantClient = await tenantPool.connect();
      try {
        await tenantClient.query(
          `INSERT INTO admin_users (tenant_id, name, username, password_hash, phone, role, status) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [tenantId, name, username, passwordHash, phone || null, role, status],
        );
      } finally {
        tenantClient.release();
      }

      return rows[0];
    } catch (err: any) {
      if (err.code === '23505') {
        throw new Error('Admin username already exists');
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async updateTenantAdminStatus(
    adminId: string,
    status: 'ACTIVE' | 'INACTIVE',
  ) {
    const client = await pool.connect();
    try {
      // 1. Get username and database_name to sync with Tenant DB
      const {rows: adminRows} = await client.query(
        `
        SELECT a.username, t.database_name 
        FROM tenant_admin_master_login a 
        JOIN tenants t ON a.tenant_id = t.id 
        WHERE a.id = $1
      `,
        [adminId],
      );

      if (adminRows.length === 0) throw new Error('Admin not found');
      const {username, database_name} = adminRows[0];

      // 2. Update Master DB
      await client.query(
        'UPDATE tenant_admin_master_login SET status = $1 WHERE id = $2',
        [status, adminId],
      );

      // 3. Sync to Tenant DB
      const tenantPool = getTenantPool(database_name);
      const tenantClient = await tenantPool.connect();
      try {
        await tenantClient.query(
          'UPDATE admin_users SET status = $1 WHERE username = $2',
          [status, username],
        );
      } finally {
        tenantClient.release();
      }
    } finally {
      client.release();
    }
  }

  async updateTenantAdminPassword(adminId: string, passwordPlain: string) {
    const {hash} = await import('argon2');
    const passwordHash = await hash(passwordPlain);
    const client = await pool.connect();
    try {
      // 1. Get username and database_name to sync with Tenant DB
      const {rows: adminRows} = await client.query(
        `
        SELECT a.username, t.database_name 
        FROM tenant_admin_master_login a 
        JOIN tenants t ON a.tenant_id = t.id 
        WHERE a.id = $1
      `,
        [adminId],
      );

      if (adminRows.length === 0) throw new Error('Admin not found');
      const {username, database_name} = adminRows[0];

      // 2. Update Master DB
      await client.query(
        'UPDATE tenant_admin_master_login SET password_hash = $1 WHERE id = $2',
        [passwordHash, adminId],
      );

      // 3. Sync to Tenant DB
      const tenantPool = getTenantPool(database_name);
      const tenantClient = await tenantPool.connect();
      try {
        await tenantClient.query(
          'UPDATE admin_users SET password_hash = $1 WHERE username = $2',
          [passwordHash, username],
        );
      } finally {
        tenantClient.release();
      }
    } finally {
      client.release();
    }
  }

  async updateTenantAdmin(
    adminId: string,
    name?: string,
    username?: string,
    passwordPlain?: string,
    phone?: string,
    role?: string,
    status?: string,
  ) {
    const client = await pool.connect();
    try {
      // 1. Get old username and database_name
      const {rows: adminRows} = await client.query(
        `
        SELECT a.username as old_username, t.database_name 
        FROM tenant_admin_master_login a 
        JOIN tenants t ON a.tenant_id = t.id 
        WHERE a.id = $1
      `,
        [adminId],
      );

      if (adminRows.length === 0) throw new Error('Admin not found');
      const {old_username, database_name} = adminRows[0];

      let passwordHash: string | undefined;
      if (passwordPlain) {
        const {hash} = await import('argon2');
        passwordHash = await hash(passwordPlain);
      }

      const setClauses: string[] = [];
      const values: any[] = [];
      let p = 1;

      if (username !== undefined) {
        setClauses.push(`username = $${p++}`);
        values.push(username);
      }
      if (name !== undefined) {
        setClauses.push(`name = $${p++}`);
        values.push(name);
      }

      if (passwordHash) {
        setClauses.push(`password_hash = $${p++}`);
        values.push(passwordHash);
      }
      if (phone !== undefined) {
        setClauses.push(`phone = $${p++}`);
        values.push(phone || null);
      }
      if (role !== undefined) {
        setClauses.push(`role = $${p++}`);
        values.push(role);
      }
      if (status !== undefined) {
        setClauses.push(`status = $${p++}`);
        values.push(status);
      }

      values.push(adminId);
      const queryStr = `UPDATE tenant_admin_master_login SET ${setClauses.join(', ')} WHERE id = $${p}`;
      await client.query(queryStr, values);

      // 3. Sync to Tenant DB
      const tenantPool = getTenantPool(database_name);
      const tenantClient = await tenantPool.connect();
      try {
        const tSetClauses: string[] = [];
        const tValues: any[] = [];
        let tp = 1;

        if (username !== undefined) {
          tSetClauses.push(`username = $${tp++}`);
          tValues.push(username);
        }
        if (name !== undefined) {
          tSetClauses.push(`name = $${tp++}`);
          tValues.push(name);
        }
        if (passwordHash) {
          tSetClauses.push(`password_hash = $${tp++}`);
          tValues.push(passwordHash);
        }
        if (phone !== undefined) {
          tSetClauses.push(`phone = $${tp++}`);
          tValues.push(phone || null);
        }
        if (role !== undefined) {
          tSetClauses.push(`role = $${tp++}`);
          tValues.push(role);
        }
        if (status !== undefined) {
          tSetClauses.push(`status = $${tp++}`);
          tValues.push(status);
        }
        tValues.push(old_username);
        const tQueryStr = `UPDATE admin_users SET ${tSetClauses.join(', ')} WHERE username = $${tp}`;
        await tenantClient.query(tQueryStr, tValues);
      } finally {
        tenantClient.release();
      }
    } catch (err: any) {
      if (err.code === '23505') {
        throw new Error('Admin username already exists');
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteTenantAdmin(adminId: string) {
    const client = await pool.connect();
    try {
      // 1. Get username and database_name
      const {rows: adminRows} = await client.query(
        `
        SELECT a.username, t.database_name 
        FROM tenant_admin_master_login a 
        JOIN tenants t ON a.tenant_id = t.id 
        WHERE a.id = $1
      `,
        [adminId],
      );

      if (adminRows.length === 0) throw new Error('Admin not found');
      const {username, database_name} = adminRows[0];

      // 2. Delete from Master DB
      await client.query(
        'DELETE FROM tenant_admin_master_login WHERE id = $1',
        [adminId],
      );

      // 3. Sync to Tenant DB
      const tenantPool = getTenantPool(database_name);
      const tenantClient = await tenantPool.connect();
      try {
        await tenantClient.query(
          'DELETE FROM admin_users WHERE username = $1',
          [username],
        );
      } finally {
        tenantClient.release();
      }
      return true;
    } finally {
      client.release();
    }
  }

  // ── master_admin_users CRUD ─────────────────────────────────────────────────

  async listMasterAdminUsers() {
    const client = await pool.connect();
    try {
      await ensureMasterTables(client);
      const {rows} = await client.query(
        'SELECT id, name, email, role, status, created_at FROM master_admin_users ORDER BY created_at DESC',
      );
      return rows;
    } finally {
      client.release();
    }
  }

  async createMasterAdminUser(
    name: string,
    email: string,
    passwordPlain: string,
    role: string,
    status: 'ACTIVE' | 'INACTIVE',
  ) {
    const {hash} = await import('argon2');
    const passwordHash = await hash(passwordPlain);
    const client = await pool.connect();
    try {
      const {rows} = await client.query(
        `INSERT INTO master_admin_users (name, email, password_hash, role, status)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, name, email, role, status, created_at`,
        [name, email, passwordHash, role, status],
      );
      return rows[0];
    } catch (err: any) {
      if (err.code === '23505') throw new Error('Email already exists');
      throw err;
    } finally {
      client.release();
    }
  }

  async updateMasterAdminUser(
    id: string,
    updates: {name?: string; email?: string; role?: string; status?: string},
  ) {
    const client = await pool.connect();
    try {
      const setClauses: string[] = [];
      const values: any[] = [];
      let p = 1;
      if (updates.name !== undefined) {
        setClauses.push(`name = $${p++}`);
        values.push(updates.name);
      }
      if (updates.email !== undefined) {
        setClauses.push(`email = $${p++}`);
        values.push(updates.email);
      }
      if (updates.role !== undefined) {
        setClauses.push(`role = $${p++}`);
        values.push(updates.role);
      }
      if (updates.status !== undefined) {
        setClauses.push(`status = $${p++}`);
        values.push(updates.status);
      }
      if (setClauses.length === 0) return null;
      values.push(id);
      const {rows} = await client.query(
        `UPDATE master_admin_users SET ${setClauses.join(', ')} WHERE id = $${p} RETURNING id, name, email, role, status`,
        values,
      );
      return rows[0] ?? null;
    } finally {
      client.release();
    }
  }

  async updateMasterAdminUserPassword(id: string, passwordPlain: string) {
    const {hash} = await import('argon2');
    const passwordHash = await hash(passwordPlain);
    const client = await pool.connect();
    try {
      await client.query(
        'UPDATE master_admin_users SET password_hash = $1 WHERE id = $2',
        [passwordHash, id],
      );
    } finally {
      client.release();
    }
  }

  async deleteMasterAdminUser(id: string) {
    const client = await pool.connect();
    try {
      const {rowCount} = await client.query(
        'DELETE FROM master_admin_users WHERE id = $1',
        [id],
      );
      return (rowCount ?? 0) > 0;
    } finally {
      client.release();
    }
  }

  async generatePasswordResetToken(email: string, urlContext?: PortalUrlContext) {
    const client = await pool.connect();
    try {
      const {rows} = await client.query(
        'SELECT id, name FROM master_admin_users WHERE email = $1 AND status = $2',
        [email, 'ACTIVE'],
      );
      if (rows.length === 0) {
        throw new Error('User not found or inactive');
      }

      const user = rows[0];

      // Step 1: Explicitly clear any existing token immediately —
      // ensures the old reset link is invalidated right away, even before the new email is sent.
      await client.query(
        'UPDATE master_admin_users SET reset_token = NULL, reset_token_expires_at = NULL WHERE id = $1',
        [user.id],
      );

      // Step 2: Generate new token
      const token = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour from now

      // Step 3: Send email — if this fails, no new token is stored, keeping the DB clean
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

      // Build reset URL strictly from server-configured APP_URL (never request Origin/Referer)
      const baseUrl = env.APP_URL.replace(/\/+$/, '');
      const resetUrl = `${baseUrl}/master/reset-password?token=${token}`;

      const emailHtml = generatePasswordResetEmailHtml({
        name: user.name || user.email,
        resetUrl,
        expiresMinutes: 60,
        hospitalName: 'HMS Admin',
        hospitalSubtext: 'Healthcare Platform Administration',
        logoUrl: `${baseUrl}/assets/brand-logo.png`,
      });
      const emailText = generatePasswordResetEmailText({
        name: user.name || user.email,
        resetUrl,
        expiresMinutes: 60,
        hospitalName: 'HMS Admin',
        hospitalSubtext: 'Healthcare Platform Administration',
      });

      await transporter.sendMail({
        from: `"HMS Admin" <${env.SYSTEM_EMAIL}>`,
        to: email,
        subject: 'Password Reset Request - HMS Admin',
        text: emailText,
        html: emailHtml,
      });

      // Step 4: Only save the new token after email is confirmed sent
      await client.query(
        'UPDATE master_admin_users SET reset_token = $1, reset_token_expires_at = $2 WHERE id = $3',
        [token, expiresAt, user.id],
      );

      return true;
    } finally {
      client.release();
    }
  }

  async resetPasswordWithToken(token: string, newPasswordPlain: string) {
    const client = await pool.connect();
    try {
      const {rows} = await client.query(
        'SELECT id FROM master_admin_users WHERE reset_token = $1 AND reset_token_expires_at > NOW() AND status = $2',
        [token, 'ACTIVE'],
      );

      if (rows.length === 0) {
        throw new Error('Invalid or expired token');
      }

      const userId = rows[0].id;
      const {hash} = await import('argon2');
      const passwordHash = await hash(newPasswordPlain);

      await client.query(
        'UPDATE master_admin_users SET password_hash = $1, reset_token = NULL, reset_token_expires_at = NULL WHERE id = $2',
        [passwordHash, userId],
      );

      return true;
    } finally {
      client.release();
    }
  }
}

export const masterService = new MasterService();
