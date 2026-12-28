/**
 * Which portal a password_reset_tokens row belongs to, from its account_table.
 *
 * Client Portal tokens (lab portal and partner client_portals accounts) are issued and
 * redeemed only by the client-portals/auth endpoints; every other token belongs to the
 * Admin Portal (tenant/auth). Each side refuses the other's tokens, so the two
 * forgot/reset flows never cross.
 */
export const CLIENT_RESET_ACCOUNT_TABLES = [
  'lab_portal_users',
  'client_portals',
] as const;
export type ClientResetAccountTable =
  (typeof CLIENT_RESET_ACCOUNT_TABLES)[number];

export function isClientResetAccountTable(
  table: unknown,
): table is ClientResetAccountTable {
  return CLIENT_RESET_ACCOUNT_TABLES.includes(table as ClientResetAccountTable);
}

/** Front-end pages the emailed links open. */
export const ADMIN_RESET_PATH = '/reset-password';
export const CLIENT_RESET_PATH = '/client/reset-password';

export const WRONG_PORTAL_FOR_ADMIN_MESSAGE =
  'This password reset link is for the Client Portal. Please open the link from your Client Portal email, or request a new link from the Client Portal login page.';
