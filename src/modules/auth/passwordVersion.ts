import { createHmac, timingSafeEqual } from 'node:crypto';

import { env } from '@/config/env.js';

/**
 * A short fingerprint of an account's stored password hash, put in its tokens.
 * Changing the password changes the fingerprint, which ends every session issued
 * before it, without a token_version column. It is keyed, so a token reveals
 * nothing about the hash.
 */
export function passwordVersionOf(passwordHash: string): string {
  return createHmac('sha256', env.JWT_SECRET)
    .update(`password-version:${passwordHash}`)
    .digest('hex')
    .slice(0, 24);
}

/** Whether a token's fingerprint is the current one. A token without one never matches. */
export function isCurrentPasswordVersion(claimed: unknown, current: string | undefined): boolean {
  if (typeof claimed !== 'string' || claimed.length !== current?.length) return false;
  return timingSafeEqual(Buffer.from(claimed), Buffer.from(current));
}
