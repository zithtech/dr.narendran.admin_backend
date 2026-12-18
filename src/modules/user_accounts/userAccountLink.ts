import type { RequestHandler } from 'express';
import type { PoolClient } from 'pg';

import { pool } from '@/db/pool.js';
import { ConflictError, ValidationError } from '@/http/errors.js';

export type LinkableEntityRole = 'DOCTOR' | 'PATIENT';
export type LinkableEntityTable = 'doctors' | 'patients';

export interface ValidateEntityUserAccountLinkOptions {
  userAccountId?: string | null | undefined;
  required: boolean;
  expectedRole: LinkableEntityRole;
  entityTable: LinkableEntityTable;
  entityLabel: string;
  excludeEntityId?: string | null | undefined;
}

/**
 * Verifies that a Doctor or Patient record links to an existing, active user
 * account with the matching role and prevents linking the same user account to
 * multiple Doctor/Patient records.
 */
export async function validateEntityUserAccountLink(
  client: PoolClient,
  options: ValidateEntityUserAccountLinkOptions,
): Promise<void> {
  const {
    userAccountId,
    required,
    expectedRole,
    entityTable,
    entityLabel,
    excludeEntityId,
  } = options;

  const trimmedId = typeof userAccountId === 'string' ? userAccountId.trim() : '';

  if (!trimmedId) {
    if (required) {
      throw new ValidationError(
        `A user account must be created and linked before creating a ${entityLabel} record.`,
      );
    }
    return;
  }

  const accountRes = await client.query<{
    id: string;
    role: string | null;
    status: string | null;
  }>(
    `SELECT id, role, status FROM user_accounts WHERE id = $1 LIMIT 1`,
    [trimmedId],
  );

  const account = accountRes.rows[0];
  if (!account) {
    throw new ValidationError(
      'Selected user account does not exist. Please create a user account in User Accounts first.',
    );
  }

  const normalizedRole = (account.role || '').trim().toUpperCase();
  if (normalizedRole !== expectedRole) {
    throw new ValidationError(
      `Selected user account must have the ${expectedRole} role to link to a ${entityLabel} record.`,
    );
  }

  const normalizedStatus = (account.status || '').trim().toUpperCase();
  if (normalizedStatus !== 'ACTIVE') {
    throw new ValidationError(
      `Selected user account must be active before linking to a ${entityLabel} record.`,
    );
  }

  const duplicateQuery = excludeEntityId
    ? `SELECT id FROM ${entityTable} WHERE user_account_id = $1 AND id != $2 LIMIT 1`
    : `SELECT id FROM ${entityTable} WHERE user_account_id = $1 LIMIT 1`;
  const duplicateParams = excludeEntityId ? [trimmedId, excludeEntityId] : [trimmedId];

  const existingLinkRes = await client.query<{ id: string }>(duplicateQuery, duplicateParams);
  if (existingLinkRes.rows.length > 0) {
    throw new ConflictError(
      `This user account is already linked to another ${entityLabel} record.`,
    );
  }
}


/**
 * Two requests can pass the duplicate check above at the same moment. The unique
 * index on `user_account_id` then rejects the second write; this turns that
 * database error into the same conflict message instead of a server error.
 * Any other error is returned unchanged, for the caller to rethrow.
 */
export function accountLinkConflict(err: unknown, entityLabel: string): unknown {
  const pgErr = err as { code?: unknown; constraint?: unknown; detail?: unknown } | null;
  const onAccountLink =
    pgErr?.code === '23505' &&
    [pgErr.constraint, pgErr.detail].some(
      (text) => typeof text === 'string' && text.includes('user_account_id'),
    );
  return onAccountLink
    ? new ConflictError(`This user account is already linked to another ${entityLabel} record.`)
    : err;
}

export interface LinkableUserAccount {
  id: string;
  username: string;
  role: string;
  status: string;
}

export interface LinkableUserAccounts {
  /** Accounts that may be linked: active, of the role, not linked to another record. */
  accounts: LinkableUserAccount[];
  /** Every active account of the role, linked or not (to explain an empty list). */
  total_active: number;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The user accounts a Doctor or Patient form may link, by the same rules as
 * validateEntityUserAccountLink: active, of the expected role, and not linked to
 * another record of the table. The record being edited keeps its own account in
 * the list. Only the fields the account picker shows are returned, so this needs
 * no access to User Accounts.
 */
export async function listLinkableUserAccounts(
  expectedRole: LinkableEntityRole,
  entityTable: LinkableEntityTable,
  editingEntityId?: string | null,
): Promise<LinkableUserAccounts> {
  const keepId = editingEntityId?.trim() ?? '';
  if (keepId && !UUID_PATTERN.test(keepId)) {
    throw new ValidationError('Invalid record id.');
  }
  // $3 picks the table: both are written out so the SQL takes no interpolated name.
  const { rows } = await pool.query<LinkableUserAccount & { linkable: boolean; is_own: boolean }>(
    `WITH own AS (
       SELECT CASE $3::text
                WHEN 'doctors' THEN (SELECT user_account_id FROM doctors WHERE id = $2::uuid)
                ELSE (SELECT user_account_id FROM patients WHERE id = $2::uuid)
              END AS account_id
     )
     SELECT u.id, u.username, u.role, u.status,
            COALESCE(u.id = (SELECT account_id FROM own), false) AS is_own,
            (UPPER(TRIM(u.status)) = 'ACTIVE'
              AND NOT EXISTS (
                SELECT 1 FROM doctors e
                 WHERE $3::text = 'doctors'
                   AND e.user_account_id = u.id AND ($2::uuid IS NULL OR e.id <> $2::uuid)
              )
              AND NOT EXISTS (
                SELECT 1 FROM patients e
                 WHERE $3::text = 'patients'
                   AND e.user_account_id = u.id AND ($2::uuid IS NULL OR e.id <> $2::uuid)
              )) AS linkable
       FROM user_accounts u
      WHERE UPPER(TRIM(u.role)) = $1
        AND (UPPER(TRIM(u.status)) = 'ACTIVE' OR u.id = (SELECT account_id FROM own))
      ORDER BY LOWER(u.username)`,
    [expectedRole, keepId || null, entityTable],
  );
  return {
    accounts: rows
      // The record's own account stays selectable even if it is no longer active.
      .filter((r) => r.linkable || r.is_own)
      .map(({ id, username, role, status }) => ({ id, username, role, status })),
    total_active: rows.filter((r) => (r.status || '').trim().toUpperCase() === 'ACTIVE').length,
  };
}

/** GET handler for a form's account picker: `?editing=<record id>` when editing. */
export function linkableUserAccountsHandler(
  expectedRole: LinkableEntityRole,
  entityTable: LinkableEntityTable,
): RequestHandler {
  return (req, res, next) => {
    const editing = typeof req.query['editing'] === 'string' ? req.query['editing'] : null;
    listLinkableUserAccounts(expectedRole, entityTable, editing)
      .then((data) => res.json({ success: true, data }))
      .catch(next);
  };
}
