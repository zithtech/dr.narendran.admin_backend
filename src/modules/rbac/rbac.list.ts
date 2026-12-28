import type { PagedArraySpec } from '@/shared/index.js';

interface PermissionRow {
  module_slug: string;
  can_read?: boolean;
  can_manage?: boolean;
  can_create?: boolean;
  can_update?: boolean;
  can_delete?: boolean;
  can_write?: boolean;
}

export interface RoleRow {
  name: string;
  description?: string | null;
  is_system_role?: boolean;
  created_at?: string | Date | null;
  permissions?: PermissionRow[];
}

const canChange = (p: PermissionRow) =>
  [p.can_manage, p.can_create, p.can_update, p.can_delete, p.can_write].includes(true);

/** What a role may open, and in how many of those modules it may change data. */
function accessOf(role: RoleRow) {
  const permissions = role.permissions ?? [];
  const open = permissions.filter((p) => p.can_read || canChange(p));
  return {
    /** A system role without its own list of modules may open all of them. */
    isFull: role.is_system_role === true && permissions.length === 0,
    modules: open.length,
    editable: permissions.filter(canChange).length,
    slugs: open.map((p) => p.module_slug),
  };
}

const typeOf = (r: RoleRow) => (r.is_system_role ? 'System' : 'Custom');

function accessLevel(r: RoleRow): string {
  const { isFull, modules, editable } = accessOf(r);
  return isFull || editable > 0 ? 'edit' : modules > 0 ? 'view' : 'none';
}

/** The Roles & Permissions table. Default roles are added in code, so it is not one query. */
export const roleListSpec: PagedArraySpec<RoleRow> = {
  search: (r) => [r.name, r.description],
  facets: { type: typeOf, access: accessLevel },
  date: (r) => r.created_at,
  sorts: {
    name: (r) => r.name.toLowerCase(),
    type: typeOf,
    permissions: (r) => {
      const { isFull, modules } = accessOf(r);
      return isFull ? Number.MAX_SAFE_INTEGER : modules;
    },
    created: (r) => (r.created_at ? new Date(r.created_at).getTime() : 0),
  },
  stats: (roles) => ({
    modules: new Set(roles.flatMap((r) => accessOf(r).slugs)).size,
  }),
};
