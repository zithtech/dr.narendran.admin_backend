import * as argon2 from 'argon2';

import {pool} from '@/db/pool.js';
import {ValidationError} from '@/http/errors.js';
import {
  replaceInitialCredentialIfHeld,
  storeInitialCredential,
} from '@/modules/onboarding/onboardingCredential.js';

export interface CreateUserAccountInput {
  username: string;
  password?: string | null | undefined;
  role: string;
  status: 'ACTIVE' | 'INACTIVE';
}

export interface UpdateUserAccountInput {
  id: string;
  username: string;
  password?: string | null | undefined;
  role: string;
  status: 'ACTIVE' | 'INACTIVE';
}

const BUILTIN_ROLE_NAMES = new Set(['ADMIN', 'SUPER_ADMIN', 'DOCTOR', 'PATIENT']);

let roleColumnFlexibleEnsured = false;

async function ensureCustomRoleColumnSupport(client: any): Promise<void> {
  if (roleColumnFlexibleEnsured) return;
  try {
    await client.query(`
      DO $$
      DECLARE
        c RECORD;
        col_type text;
      BEGIN
        FOR c IN
          SELECT conname
          FROM pg_constraint
          WHERE conrelid = 'public.user_accounts'::regclass
            AND contype = 'c'
            AND pg_get_constraintdef(oid) ILIKE '%role%'
        LOOP
          EXECUTE format('ALTER TABLE public.user_accounts DROP CONSTRAINT IF EXISTS %I', c.conname);
        END LOOP;

        SELECT data_type INTO col_type
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'user_accounts'
          AND column_name = 'role';

        IF col_type = 'USER-DEFINED' THEN
          ALTER TABLE public.user_accounts ALTER COLUMN role TYPE varchar(50) USING role::text;
        END IF;
      END
      $$;
    `);
    roleColumnFlexibleEnsured = true;
  } catch {
    // Do not block queries on restricted DB permissions
  }
}

async function resolveCanonicalRole(client: any, rawRole: string): Promise<string> {
  const cleanRole = (rawRole || '').trim();
  if (!cleanRole) {
    throw new ValidationError('Role is required');
  }

  try {
    const {rows} = await client.query(
      // Exact name wins; otherwise fall back to a case-insensitive match so legacy
      // values (e.g. "PATIENT" for "Patient") still map to the defined role.
      `SELECT name FROM rbac_roles
        WHERE LOWER(name) = LOWER($1)
        ORDER BY (name = $1) DESC, created_at ASC
        LIMIT 1`,
      [cleanRole],
    );
    if (rows[0]?.name) {
      return String(rows[0].name);
    }

    if (BUILTIN_ROLE_NAMES.has(cleanRole.toUpperCase())) {
      return cleanRole.toUpperCase();
    }

    const {rows: anyRoles} = await client.query(
      `SELECT EXISTS(SELECT 1 FROM rbac_roles LIMIT 1) AS "exists"`,
    );
    if (anyRoles[0]?.exists) {
      throw new ValidationError(`Role "${cleanRole}" does not exist in Role Management.`);
    }
  } catch (err) {
    if (err instanceof ValidationError) {
      throw err;
    }
  }

  return cleanRole;
}

export class UserAccountsService {
  async getAllUserAccounts() {
    const client = await pool.connect();
    try {
      const {rows} = await client.query(`
        SELECT id, username, role, status, created_at, updated_at 
        FROM user_accounts 
        ORDER BY created_at DESC
      `);
      return rows;
    } finally {
      client.release();
    }
  }

  async getUserAccountById(id: string) {
    const client = await pool.connect();
    try {
      const {rows} = await client.query(
        'SELECT id, username, role, status, created_at, updated_at FROM user_accounts WHERE id = $1',
        [id],
      );
      return rows[0] || null;
    } finally {
      client.release();
    }
  }

  async createUserAccount(data: CreateUserAccountInput) {
    const client = await pool.connect();
    try {
      await ensureCustomRoleColumnSupport(client);
      const canonicalRole = await resolveCanonicalRole(client, data.role);
      const passwordHash = data.password
        ? await argon2.hash(data.password)
        : '';
      const {rows} = await client.query(
        `INSERT INTO user_accounts (username, password_hash, role, status, created_at, updated_at) 
         VALUES ($1, $2, $3, $4, NOW(), NOW()) RETURNING id, username, role, status, created_at, updated_at`,
        [data.username, passwordHash, canonicalRole, data.status],
      );
      if (rows[0]?.id && data.password) {
        // Encrypted, for the onboarding email only; see onboardingCredential.ts.
        await storeInitialCredential(String(rows[0].id), data.password);
      }
      return rows[0];
    } finally {
      client.release();
    }
  }

  async updateUserAccount(data: UpdateUserAccountInput) {
    const client = await pool.connect();
    try {
      await ensureCustomRoleColumnSupport(client);
      const canonicalRole = await resolveCanonicalRole(client, data.role);
      if (data.password) {
        const passwordHash = await argon2.hash(data.password);
        const {rows} = await client.query(
          `UPDATE user_accounts 
           SET username = $1, password_hash = $2, role = $3, status = $4, updated_at = NOW() 
           WHERE id = $5 RETURNING id, username, role, status, created_at, updated_at`,
          [data.username, passwordHash, canonicalRole, data.status, data.id],
        );
        if (rows[0]) {
          // Only while the onboarding email is still waiting to go out.
          await replaceInitialCredentialIfHeld(String(data.id), data.password);
        }
        return rows[0] || null;
      } else {
        const {rows} = await client.query(
          `UPDATE user_accounts 
           SET username = $1, role = $2, status = $3, updated_at = NOW() 
           WHERE id = $4 RETURNING id, username, role, status, created_at, updated_at`,
          [data.username, canonicalRole, data.status, data.id],
        );
        return rows[0] || null;
      }
    } finally {
      client.release();
    }
  }

  async deleteUserAccount(id: string) {
    const client = await pool.connect();
    try {
      const {rowCount} = await client.query(
        'DELETE FROM user_accounts WHERE id = $1',
        [id],
      );
      return rowCount !== null && rowCount > 0;
    } finally {
      client.release();
    }
  }
}

export const userAccountsService = new UserAccountsService();
