import type { PoolClient } from 'pg';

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

