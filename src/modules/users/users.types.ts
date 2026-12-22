/**
 * Types for the `users` table.
 *
 * These live next to the repository that owns the table, not in a shared
 * `types/` dump, so renaming a column has a one-directory blast radius.
 *
 * The split between `UserRow` and `User` is deliberate and load-bearing:
 * `UserRow` can carry `passwordHash`, `User` cannot. A controller that
 * accidentally returns a `User` therefore cannot leak a password hash, because
 * the type simply has no such field.
 */

export const USER_ROLES = ['doctor', 'patient', 'admin'] as const;

export const MASTER_ADMIN_ROLE = 'master-admin' as const;

export type UserRole = (typeof USER_ROLES)[number];

/**
 * Role carried on an authenticated request. `staff` marks an account with a custom
 * RBAC role (e.g. "Receptionist"); `client_portal` marks a lab / client-portal
 * account. Neither is one of USER_ROLES, deliberately, so they never
 * satisfy requireRole("admin" | "doctor" | "patient") or the admin branch of
 * requireSelfOrRole. Such accounts get access only through explicit RBAC
 * permissions on their configured role (rbacRole).
 */
export type AuthRole = UserRole | 'staff' | 'client_portal';

/** The public shape - safe to serialise into an HTTP response. */
export interface User {
  id: string;
  email: string;
  fullName: string;
  role: UserRole;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * A row including the password hash. Returned ONLY by
 * `findByEmailWithPassword`, used ONLY by the auth service, and never returned
 * from a controller.
 */
export interface UserWithPassword extends User {
  passwordHash: string;
  tokenVersion: number;
}

/**
 * The minimum needed to authorize a request: read on every authenticated call
 * by `requireAuth` to confirm the token has not been revoked and the account
 * still exists. Deliberately narrow - no password hash, no timestamps.
 */
export interface UserAuthContext {
  id: string;
  email: string;
  role: AuthRole;
  rbacRole?: string | undefined;
  isMasterAdmin?: boolean | undefined;
  tokenVersion: number;
  /** Partner portal accounts only: see passwordVersion.ts. */
  passwordVersion?: string | undefined;
}

export interface CreateUserData {
  email: string;
  passwordHash: string;
  fullName: string;
  role: UserRole;
}

/**
 * Fields are `?: T | undefined` rather than plain `?: T` because
 * `exactOptionalPropertyTypes` is on: that distinguishes "key absent" from
 * "key present but undefined", and callers forward optional values straight
 * through from a parsed request body. Spelling out `| undefined` is what lets
 * `{email: undefined}` be passed without a cast, which the COALESCE-based
 * UPDATE in the repository treats as "leave this column alone".
 */
export interface UpdateUserData {
  email?: string | undefined;
  fullName?: string | undefined;
  role?: UserRole | undefined;
}

export interface ListUsersFilter {
  role?: UserRole | undefined;
  limit: number;
  offset: number;
}
