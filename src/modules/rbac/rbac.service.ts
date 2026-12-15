import { pool } from '@/db/pool.js';
import type { Pool, PoolClient } from 'pg';
import { NotFoundError, ValidationError } from '@/http/errors.js';

export interface PermissionInput {
  module_slug: string;
  can_read: boolean;
  can_write?: boolean | undefined;
  can_create?: boolean | undefined;
  can_update?: boolean | undefined;
  can_delete: boolean;
  can_manage?: boolean | undefined;
}

export interface RoleInput {
  name: string;
  description: string;
  permissions: PermissionInput[];
}

export interface ModuleDefinition {
  slug: string;
  name: string;
  category: string;
  description: string;
}

export const AVAILABLE_MODULES: ModuleDefinition[] = [
  // Facility Management
  {
    slug: 'HOSPITALS',
    name: 'Hospitals',
    category: 'Facility Management',
    description: 'Manage hospitals, medical centers, and main facility profiles',
  },
  {
    slug: 'BRANCHES',
    name: 'Hospital Branches',
    category: 'Facility Management',
    description: 'Manage hospital branch locations, clinics, and contact details',
  },
  {
    slug: 'ROOMS',
    name: 'Room Management',
    category: 'Facility Management',
    description: 'Manage hospital rooms, room types, floors and availability',
  },
  {
    slug: 'BEDS',
    name: 'Bed Management',
    category: 'Facility Management',
    description: 'Manage beds in each room and their current status',
  },
  {
    slug: 'BED_BOOKINGS',
    name: 'Bed Booking',
    category: 'Facility Management',
    description: 'Assign beds to patients, discharge patients and cancel bookings',
  },

  // Clinical & Consultations
  {
    slug: 'DOCTORS',
    name: 'Doctors',
    category: 'Clinical & Consultations',
    description: 'Manage doctor profiles, specializations, qualifications, and credentials',
  },
  {
    slug: 'MEDICAL_RECORDS',
    name: 'Medical Records',
    category: 'Clinical & Consultations',
    description: 'View lab reports and medical documents linked to prescriptions',
  },
  {
    slug: 'AVAILABILITY',
    name: 'Availability & Slots',
    category: 'Clinical & Consultations',
    description: 'Configure doctor weekly consultation hours and appointment slot duration',
  },
  {
    slug: 'APPOINTMENTS',
    name: 'Appointments',
    category: 'Clinical & Consultations',
    description: 'Schedule, track, manage, reschedule, and cancel patient consultations',
  },
  {
    slug: 'TODAYS_SCHEDULE',
    name: "Today's Schedule",
    category: 'Clinical & Consultations',
    description: 'Live daily queue, token callouts, and doctor consultation tracking',
  },
  {
    slug: 'DOCTOR_ATTENDANCE',
    name: 'Doctor Attendance',
    category: 'Clinical & Consultations',
    description: 'Doctor personal shift, check-in/out and duty history',
  },
  {
    slug: 'PATIENTS',
    name: 'Patients',
    category: 'Clinical & Consultations',
    description: 'Manage patient records, demographics, blood group, and registration',
  },
  {
    slug: 'PATIENT_TIMELINES',
    name: 'Patient Timelines',
    category: 'Clinical & Consultations',
    description: 'View patient medical histories, chronological consultation events, and clinical timelines',
  },
  {
    slug: 'MEDICAL_RECORDS',
    name: 'Medical Records',
    category: 'Clinical & Consultations',
    description: 'Upload, manage, and review patient diagnostic documents, lab tests, and medical records',
  },
  {
    slug: 'LOCATIONS',
    name: 'Location Management',
    category: 'Clinical & Consultations',
    description: 'Configure and manage doctor practice locations, consultation rooms, and clinic coordinates',
  },
  {
    slug: 'PRESCRIPTIONS',
    name: 'Prescriptions',
    category: 'Clinical & Consultations',
    description: 'Create, view, and print doctor e-prescriptions and clinical records',
  },

  // Pharmacy & Inventory
  {
    slug: 'PHARMACY',
    name: 'Pharmacy',
    category: 'Pharmacy & Inventory',
    description: 'Manage medicines master catalog, generic formulations, brands, and pricing',
  },
  {
    slug: 'INVENTORY',
    name: 'Medicine Inventory',
    category: 'Pharmacy & Inventory',
    description: 'Track medicine stock levels, batch numbers, reorder points, and expiry',
  },
  {
    slug: 'MEDICINE_PACKAGES',
    name: 'Medicine Packages',
    category: 'Pharmacy & Inventory',
    description: 'Create, edit, and group pharmacy medicines into reusable consultation packages',
  },
  {
    slug: 'ORDERS',
    name: 'Pharmacy Orders',
    category: 'Pharmacy & Inventory',
    description: 'Manage patient pharmacy orders, fulfillment status, and order dispatch',
  },

  // Laboratory & Diagnostics
  {
    slug: 'LABS',
    name: 'Linked Labs',
    category: 'Laboratory & Diagnostics',
    description: 'Manage connected diagnostic laboratories, partner centers, and credentials',
  },
  {
    slug: 'LAB_SERVICES',
    name: 'Lab Services',
    category: 'Laboratory & Diagnostics',
    description: 'Manage diagnostic lab test master list, test parameters, sample types, and pricing',
  },
  {
    slug: 'LINKED_MEDICALS',
    name: 'Linked Medicals',
    category: 'Laboratory & Diagnostics',
    description: 'Manage affiliated retail pharmacies, medical stores, and partner locations',
  },
  {
    slug: 'ALLIANCE_DOCTORS',
    name: 'Alliances – Doctor Management',
    category: 'Network',
    description: 'Manage alliance partner doctors, external medical specialists, and clinic affiliations',
  },
  {
    slug: 'REFERRALS',
    name: 'Referrals',
    category: 'Network',
    description: 'Manage referral partners, specialists, and the medical referral directory',
  },

  // Administration & Security
  {
    slug: 'CLIENT_PORTALS',
    name: 'Client Portals',
    category: 'Administration & Security',
    description: 'Manage external lab partner credentials, unique login tokens, and portal access',
  },
  {
    slug: 'USERS',
    name: 'User Accounts',
    category: 'Administration & Security',
    description: 'Manage administrator and staff system login accounts, active status, and passwords',
  },
  {
    slug: 'STAFF',
    name: 'Staff Management',
    category: 'Administration & Security',
    description: 'Manage hospital staff profiles, employee codes, shift timings, and documents',
  },
  {
    slug: 'ATTENDANCE',
    name: 'Attendance & Shifts',
    category: 'Administration & Security',
    description: 'Monitor hospital-wide attendance, manage shifts, manual entry, and payroll reports',
  },
  {
    slug: 'SHIFT_MANAGEMENT',
    name: 'Shift Management',
    category: 'Administration & Security',
    description: 'View, create, edit, activate / deactivate and delete duty shifts',
  },
  {
    slug: 'SHIFT_ASSIGNMENTS',
    name: 'Shift Assignments',
    category: 'Administration & Security',
    description:
      'View shift assignments and history (Read), assign shifts (Create), manage assignments (Update / Delete)',
  },
  {
    slug: 'ROLES',
    name: 'Roles & Permissions',
    category: 'Administration & Security',
    description: 'Configure dynamic user roles and module-level read, write, and delete permissions',
  },
  {
    slug: 'SETTINGS',
    name: 'System Settings',
    category: 'Administration & Security',
    description: 'Manage clinic branding, consultation settings, and system configuration',
  },

  // Support & Reviews
  {
    slug: 'REVIEWS',
    name: 'Ratings & Reviews',
    category: 'Support & Reviews',
    description: 'Monitor patient doctor reviews, star ratings, and consultation feedback',
  },
  {
    slug: 'PATIENT_SUPPORT',
    name: 'Patient Support',
    category: 'Support & Reviews',
    description: 'Handle patient support inquiries, live chat, and customer service tickets',
  },
  {
    slug: 'DOCTOR_SUPPORT',
    name: 'Doctor Support',
    category: 'Support & Reviews',
    description: 'Manage doctor inquiries, clinical support tickets, and communication',
  },
  {
    slug: 'SUPPORT',
    name: 'General Support',
    category: 'Support & Reviews',
    description: 'System-wide support ticketing and inquiry help desk',
  },
  {
    slug: 'CHAT',
    name: 'Chat',
    category: 'Support & Reviews',
    description: 'Direct messaging and real-time communication with doctors, patients, and staff',
  },
];

export type RbacAction = 'read' | 'create' | 'update' | 'delete' | 'manage' | 'write';

function normalizePermissionRow(
  p: Partial<PermissionInput> & { module_slug: string; role_name?: string }
): PermissionInput & { role_name?: string } {
  const canManage = Boolean(p.can_manage);
  const canReadRaw = Boolean(p.can_read || canManage);
  // `can_write` is derived on save (create OR update), so it must not grant
  // both back. It only stands for "create and update" on legacy rows saved
  // before the separate create/update flags existed (neither flag set).
  const hasGranularWrite = Boolean(p.can_create) || Boolean(p.can_update);
  const canWriteLegacy = Boolean(p.can_write) && !hasGranularWrite;
  const canCreate = Boolean(canManage || canWriteLegacy || p.can_create);
  const canUpdate = Boolean(canManage || canWriteLegacy || p.can_update);
  const canDelete = Boolean(canManage || p.can_delete);
  const canManageResolved = Boolean(canManage || (canReadRaw && canCreate && canUpdate && canDelete));
  const canWrite = Boolean(canManageResolved || canCreate || canUpdate);
  const canRead = Boolean(canManageResolved || canReadRaw);

  return {
    ...(p.role_name ? { role_name: p.role_name } : {}),
    module_slug: p.module_slug,
    can_read: canRead,
    can_write: canWrite,
    can_create: canCreate,
    can_update: canUpdate,
    can_delete: canDelete,
    can_manage: canManageResolved,
  };
}

function satisfiesPermissionAction(perm: PermissionInput, action: RbacAction): boolean {
  const norm = normalizePermissionRow(perm);
  if (norm.can_manage) return true;
  switch (action) {
    case 'read':
      return Boolean(norm.can_read);
    // can_write is derived from these two, so it is not consulted here:
    // Create must not imply Update, nor the reverse.
    // Create and update are independent: can_write (create OR update) never substitutes
    // for either, so a Create-only role cannot edit, and an Update-only role cannot create.
    case 'create':
      return Boolean(norm.can_create || norm.can_manage);
    case 'update':
      return Boolean(norm.can_update || norm.can_manage);
    case 'delete':
      return Boolean(norm.can_delete);
    case 'manage':
      return Boolean(norm.can_manage);
    case 'write':
      return Boolean(norm.can_write || norm.can_create || norm.can_update || norm.can_manage);
    default:
      return false;
  }
}

let granularColumnsEnsured = false;

async function ensureGranularPermissionColumns(client: {
  query: (sql: string, params?: unknown[]) => Promise<unknown>;
}): Promise<void> {
  if (granularColumnsEnsured || process.env['NODE_ENV'] === 'test' || process.env['VITEST']) {
    return;
  }
  try {
    await client.query(`
      ALTER TABLE rbac_role_permissions
        ADD COLUMN IF NOT EXISTS can_create boolean DEFAULT false,
        ADD COLUMN IF NOT EXISTS can_update boolean DEFAULT false,
        ADD COLUMN IF NOT EXISTS can_manage boolean DEFAULT false
    `);
    granularColumnsEnsured = true;
  } catch {
    // Non-fatal if migration hasn't run yet or restricted DDL
  }
}

const DOCTOR_DEFAULT_PERMISSIONS: PermissionInput[] = [
  { module_slug: 'DOCTORS', can_read: true, can_create: false, can_update: true, can_write: true, can_delete: false, can_manage: false },
  { module_slug: 'AVAILABILITY', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: true, can_manage: true },
  { module_slug: 'APPOINTMENTS', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: true, can_manage: true },
  { module_slug: 'TODAYS_SCHEDULE', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: true, can_manage: true },
  { module_slug: 'PATIENTS', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: false, can_manage: false },
  { module_slug: 'PATIENT_TIMELINES', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: false, can_manage: false },
  { module_slug: 'MEDICAL_RECORDS', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: false, can_manage: false },
  { module_slug: 'LOCATIONS', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: true, can_manage: true },
  { module_slug: 'PRESCRIPTIONS', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: true, can_manage: true },
  { module_slug: 'MEDICINE_PACKAGES', can_read: true, can_create: false, can_update: false, can_write: false, can_delete: false, can_manage: false },
  { module_slug: 'REVIEWS', can_read: true, can_create: false, can_update: false, can_write: false, can_delete: false, can_manage: false },
  { module_slug: 'DOCTOR_SUPPORT', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: false, can_manage: false },
  { module_slug: 'CHAT', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: false, can_manage: false },
  { module_slug: 'SUPPORT', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: false, can_manage: false },
  { module_slug: 'CHAT', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: false, can_manage: false },
];

export const PATIENT_DEFAULT_PERMISSIONS: PermissionInput[] = [
  { module_slug: 'DOCTORS', can_read: true, can_create: false, can_update: false, can_write: false, can_delete: false, can_manage: false },
  { module_slug: 'AVAILABILITY', can_read: true, can_create: false, can_update: false, can_write: false, can_delete: false, can_manage: false },
  { module_slug: 'LOCATIONS', can_read: true, can_create: false, can_update: false, can_write: false, can_delete: false, can_manage: false },
  { module_slug: 'APPOINTMENTS', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: false, can_manage: false },
  { module_slug: 'PRESCRIPTIONS', can_read: true, can_create: false, can_update: false, can_write: false, can_delete: false, can_manage: false },
  { module_slug: 'PATIENT_SUPPORT', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: false, can_manage: false },
  { module_slug: 'SUPPORT', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: false, can_manage: false },
  { module_slug: 'CHAT', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: false, can_manage: false },
  { module_slug: 'REVIEWS', can_read: true, can_create: true, can_update: true, can_write: true, can_delete: false, can_manage: false },
];

export type PortalType = 'PATIENT' | 'DOCTOR' | 'ADMIN';

/**
 * Modules that can be configured as "Default Modules" for each login type.
 * Only these slugs are considered when resolving a portal's default modules;
 * every other module is reachable only through an explicit RBAC grant.
 */
export const PORTAL_CONFIGURABLE_MODULES: Record<PortalType, string[]> = {
  PATIENT: ['DASHBOARD', 'DOCTORS', 'AVAILABILITY', 'APPOINTMENTS', 'PRESCRIPTIONS', 'MEDICAL_RECORDS'],
  DOCTOR: [
    'DASHBOARD',
    'TODAYS_SCHEDULE',
    'AVAILABILITY',
    'APPOINTMENTS',
    'PATIENTS',
    'PATIENT_TIMELINES',
    'PRESCRIPTIONS',
    'MEDICAL_RECORDS',
    'ATTENDANCE',
  ],
  ADMIN: [
    'DASHBOARD',
    'HOSPITALS',
    'BRANCHES',
    'DOCTORS',
    'APPOINTMENTS',
    'PATIENTS',
    'PRESCRIPTIONS',
    'MEDICAL_RECORDS',
    'ROLES',
    'USERS',
    'STAFF',
    'ATTENDANCE',
    'SETTINGS',
  ],
};

/**
 * `portal_module_configs.portal_type` of the Common Modules rows. Common Modules
 * is the hospital-wide on/off switch per module; each role's Default Package
 * (the PATIENT / DOCTOR / ADMIN rows) can only use modules that are on here.
 */
export const COMMON_PORTAL = 'COMMON';

export type PortalConfigTarget = PortalType | typeof COMMON_PORTAL;

const PORTAL_TYPES: PortalType[] = ['PATIENT', 'DOCTOR', 'ADMIN'];

/** (portal, module) pairs a Default Package can configure, as two parallel arrays for unnest(). */
function configurablePairs(): { portals: string[]; slugs: string[] } {
  const portals: string[] = [];
  const slugs: string[] = [];
  for (const p of PORTAL_TYPES) {
    for (const s of PORTAL_CONFIGURABLE_MODULES[p]) {
      portals.push(p);
      slugs.push(s);
    }
  }
  return { portals, slugs };
}

/**
 * Turns on in Common Modules every module that is on (or mandatory) in a
 * Default Package that can configure it. Reuses the existing Common row; adds
 * one only if the module has none yet.
 */
async function syncCommonFromDefaultPackages(db: Pool | PoolClient): Promise<void> {
  const { portals, slugs } = configurablePairs();
  await db.query(
    `INSERT INTO portal_module_configs (portal_type, module_slug, is_mandatory, is_enabled, updated_at)
     SELECT DISTINCT $1, c.module_slug, false, true, now()
       FROM portal_module_configs c
       JOIN unnest($2::text[], $3::text[]) AS p(portal_type, module_slug)
         ON p.portal_type = c.portal_type AND p.module_slug = UPPER(c.module_slug)
      WHERE c.is_enabled OR c.is_mandatory
     ON CONFLICT (portal_type, module_slug)
     DO UPDATE SET is_enabled = true, updated_at = now()
      WHERE portal_module_configs.is_enabled = false`,
    [COMMON_PORTAL, portals, slugs],
  );
}

const SUPER_ADMIN_ROLE_NAMES = new Set(['SUPER_ADMIN', 'SUPER ADMIN', 'SYSTEM ADMINISTRATOR']);

function isSuperAdminRoleName(roleName: string): boolean {
  return SUPER_ADMIN_ROLE_NAMES.has(roleName.trim().toUpperCase());
}

/** Maps a login role to the portal whose Default Modules apply to it (null = RBAC only). */
export function resolvePortalType(roleName?: string | null): PortalType | null {
  const upper = (roleName ?? '').trim().toUpperCase();
  if (!upper || SUPER_ADMIN_ROLE_NAMES.has(upper)) return null;
  if (upper.includes('PATIENT')) return 'PATIENT';
  if (upper === 'PHYSICIAN' || upper === 'CLINICIAN' || upper.includes('DOCTOR')) return 'DOCTOR';
  if (upper === 'ADMIN' || upper === 'ADMINISTRATOR') return 'ADMIN';
  return null;
}

const FULL_ACCESS_ROW = {
  can_read: true,
  can_create: true,
  can_update: true,
  can_write: true,
  can_delete: true,
  can_manage: true,
};

/** Action template applied to a default module when RBAC grants nothing explicit for it. */
function defaultActionTemplate(portalType: PortalType, slug: string): PermissionInput {
  if (portalType === 'ADMIN') return { module_slug: slug, ...FULL_ACCESS_ROW };
  const source = portalType === 'DOCTOR' ? DOCTOR_DEFAULT_PERMISSIONS : PATIENT_DEFAULT_PERMISSIONS;
  const found = source.find((p) => p.module_slug === slug);
  return found
    ? { ...found }
    : {
        module_slug: slug,
        can_read: true,
        can_create: false,
        can_update: false,
        can_write: false,
        can_delete: false,
        can_manage: false,
      };
}

function grantsAnything(p: PermissionInput): boolean {
  return Boolean(p.can_read || p.can_create || p.can_update || p.can_write || p.can_delete || p.can_manage);
}

export interface EffectiveAccess {
  roleName: string;
  portalType: PortalType | null;
  /** Super admin / system role: every module, every action. */
  fullAccess: boolean;
  /** Default Modules configuration for the user's portal. */
  modules: Array<{ module_slug: string; is_mandatory: boolean; is_enabled: boolean }>;
  /** Final per-module permissions (Default Modules merged with RBAC grants). */
  permissions: PermissionInput[];
  /** Every real module slug, so clients know which nav slugs are governed by RBAC. */
  knownModules: string[];
  /**
   * Modules switched off for this login: off in Common Modules, or off in the
   * role's Default Package. No fallback may grant these.
   */
  disabledModules: string[];
}

const EFFECTIVE_ACCESS_TTL_MS = 10_000;
const effectiveAccessCache = new Map<string, { at: number; value: EffectiveAccess }>();

export function invalidateEffectiveAccessCache(): void {
  effectiveAccessCache.clear();
}

let portalConfigsEnsured = false;

async function upsertRolePermissions(
  client: any,
  roleName: string,
  permissions: PermissionInput[]
): Promise<void> {
  for (const rawPerm of permissions) {
    const slug = (rawPerm.module_slug || '').trim().toUpperCase();
    if (!slug) continue;

    // Guarantee module slug exists in rbac_modules before FK insert
    const modDef = AVAILABLE_MODULES.find((m) => m.slug === slug);
    if (modDef) {
      await client.query(
        `INSERT INTO rbac_modules (slug, name, description)
         VALUES ($1, $2, $3)
         ON CONFLICT (slug) DO NOTHING`,
        [modDef.slug, modDef.name, modDef.description]
      );
    } else {
      // A slug the backend does not define (for example a module added only to
      // the frontend navigation) would break the rbac_modules foreign key and
      // fail the whole role save. Skip it unless it is already in rbac_modules.
      const { rows: known } = await client.query(`SELECT 1 FROM rbac_modules WHERE slug = $1`, [slug]);
      if (known.length === 0) {
        console.warn(`[rbac] Skipping permission for unknown module "${slug}"`);
        continue;
      }
    }

    const p = normalizePermissionRow({ ...rawPerm, module_slug: slug });

    await client.query(
      `INSERT INTO rbac_role_permissions (
         role_name, module_slug, can_read, can_write, can_delete, can_create, can_update, can_manage
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (role_name, module_slug) DO UPDATE SET
         can_read = EXCLUDED.can_read,
         can_write = EXCLUDED.can_write,
         can_delete = EXCLUDED.can_delete,
         can_create = EXCLUDED.can_create,
         can_update = EXCLUDED.can_update,
         can_manage = EXCLUDED.can_manage`,
      [
        roleName,
        slug,
        Boolean(p.can_read),
        Boolean(p.can_write),
        Boolean(p.can_delete),
        Boolean(p.can_create),
        Boolean(p.can_update),
        Boolean(p.can_manage),
      ]
    );
  }
}

export const rbacService = {
  async getModules() {
    const client = await pool.connect();
    try {
      // Self-heal: ensure all available application modules exist in rbac_modules
      for (const mod of AVAILABLE_MODULES) {
        try {
          await client.query(
            `INSERT INTO rbac_modules (slug, name, description)
             VALUES ($1, $2, $3)
             ON CONFLICT (slug) DO UPDATE SET
               name = EXCLUDED.name,
               description = EXCLUDED.description`,
            [mod.slug, mod.name, mod.description]
          );
        } catch {
          // Continue if already seeded or transient constraint
        }
      }

      const { rows } = await client.query(
        `SELECT slug, name, description FROM rbac_modules ORDER BY name ASC`
      );

      const categoryMap = new Map(AVAILABLE_MODULES.map((m) => [m.slug, m.category]));
      return rows.map((r) => ({
        ...r,
        category: categoryMap.get(r.slug) || 'General',
      }));
    } catch {
      // If DB error, gracefully fallback to AVAILABLE_MODULES so UI never breaks
      return AVAILABLE_MODULES;
    } finally {
      client.release();
    }
  },

  async getRoles() {
    const client = await pool.connect();
    try {
      await ensureGranularPermissionColumns(client);
      const { rows: roles } = await client.query(
        `SELECT name, description, is_system_role, created_at FROM rbac_roles ORDER BY created_at ASC`
      );

      let permissions: Array<Partial<PermissionInput> & { module_slug: string; role_name: string }>;
      try {
        const res = await client.query(
          `SELECT role_name, module_slug, can_read, can_write, can_delete, can_create, can_update, can_manage
           FROM rbac_role_permissions`
        );
        permissions = res.rows;
      } catch {
        const res = await client.query(
          `SELECT role_name, module_slug, can_read, can_write, can_delete FROM rbac_role_permissions`
        );
        permissions = res.rows;
      }

      const fullAdminPermissions = AVAILABLE_MODULES.map((m) =>
        normalizePermissionRow({
          module_slug: m.slug,
          can_read: true,
          can_create: true,
          can_update: true,
          can_write: true,
          can_delete: true,
          can_manage: true,
        })
      );

      const roleList = roles.map((role) => {
        const isSysAdmin =
          role.is_system_role ||
          ['SUPER_ADMIN', 'SUPER ADMIN', 'SYSTEM ADMINISTRATOR'].includes(
            (role.name || '').toUpperCase()
          );

        const rolePerms = permissions
          .filter((p) => p.role_name.toLowerCase() === role.name.toLowerCase())
          .map((p) => normalizePermissionRow(p));

        if (rolePerms.length > 0) {
          const roleUpper = (role.name || '').toUpperCase();
          if (isSysAdmin || roleUpper === 'ADMIN') {
            const existingSlugs = new Set(rolePerms.map((p) => p.module_slug.toUpperCase()));
            const missingPerms = AVAILABLE_MODULES.filter((m) => !existingSlugs.has(m.slug)).map((m) =>
              normalizePermissionRow({
                role_name: role.name,
                module_slug: m.slug,
                can_read: true,
                can_create: true,
                can_update: true,
                can_write: true,
                can_delete: true,
                can_manage: true,
              }),
            );
            return {
              ...role,
              permissions: [...rolePerms, ...missingPerms],
            };
          }
          return {
            ...role,
            permissions: rolePerms,
          };
        }

        const roleUpper = (role.name || '').toUpperCase();
        if (isSysAdmin || roleUpper === 'ADMIN') {
          return {
            ...role,
            permissions: fullAdminPermissions.map((p) => ({
              role_name: role.name,
              ...p,
            })),
          };
        }

        return {
          ...role,
          permissions: [],
        };
      });

      // Ensure default system roles appear if not in database
      const existingNames = new Set(roleList.map((r) => r.name.toUpperCase()));
      if (!existingNames.has('SUPER_ADMIN') && !existingNames.has('ADMIN')) {
        roleList.unshift({
          name: 'ADMIN',
          description: 'Full access to all facilities, clinical modules, pharmacy, labs, and administration.',
          is_system_role: true,
          created_at: new Date(),
          permissions: fullAdminPermissions.map((p) => ({
            role_name: 'ADMIN',
            ...p,
          })),
        });
      }
      if (!existingNames.has('DOCTOR')) {
        roleList.push({
          name: 'DOCTOR',
          description: 'Access to appointment queues, patient consults, and e-prescriptions.',
          is_system_role: false,
          created_at: new Date(),
          permissions: DOCTOR_DEFAULT_PERMISSIONS.map((p) => ({
            role_name: 'DOCTOR',
            ...p,
          })),
        });
      }
      if (!existingNames.has('PATIENT')) {
        roleList.push({
          name: 'PATIENT',
          description: 'Patient portal access for browsing active doctors, viewing availability & slots, and booking appointments.',
          is_system_role: false,
          created_at: new Date(),
          permissions: PATIENT_DEFAULT_PERMISSIONS.map((p) => ({
            role_name: 'PATIENT',
            ...p,
          })),
        });
      }

      return roleList;
    } finally {
      client.release();
    }
  },

  async getRoleByName(name: string) {
    const client = await pool.connect();
    try {
      await ensureGranularPermissionColumns(client);
      const cleanName = (name || '').trim();
      const upper = cleanName.toUpperCase();
      const isSysAdmin =
        upper === 'SUPER_ADMIN' ||
        upper === 'ADMIN' ||
        upper === 'SUPER ADMIN' ||
        upper === 'ADMINISTRATOR' ||
        upper === 'SYSTEM ADMINISTRATOR';

      const fullAdminPermissions = AVAILABLE_MODULES.map((m) =>
        normalizePermissionRow({
          module_slug: m.slug,
          can_read: true,
          can_create: true,
          can_update: true,
          can_write: true,
          can_delete: true,
          can_manage: true,
        })
      );

      const { rows: roles } = await client.query(
        `SELECT name, description, is_system_role FROM rbac_roles WHERE LOWER(name) = LOWER($1)`,
        [cleanName]
      );

      // Auto-fallback only when role has not been persisted to rbac_roles yet
      if (roles.length === 0) {
        if (isSysAdmin) {
          return {
            name: cleanName,
            description: 'System Administrator with full access across all application modules',
            is_system_role: true,
            permissions: fullAdminPermissions,
          };
        }
        if (upper === 'DOCTOR') {
          return {
            name: 'DOCTOR',
            description: 'Doctor / Clinician',
            is_system_role: false,
            permissions: DOCTOR_DEFAULT_PERMISSIONS,
          };
        }
        if (upper === 'PATIENT') {
          const permissions = PATIENT_DEFAULT_PERMISSIONS.map((p) => normalizePermissionRow(p));
          return {
            name: 'PATIENT',
            description: 'Patient portal access for browsing active doctors, viewing availability & slots, and booking appointments.',
            is_system_role: false,
            permissions,
          };
        }
        throw new NotFoundError('Role not found');
      }

      let rawPermissions: Array<Partial<PermissionInput> & { module_slug: string }>;
      try {
        const res = await client.query(
          `SELECT module_slug, can_read, can_write, can_delete, can_create, can_update, can_manage
           FROM rbac_role_permissions
           WHERE LOWER(role_name) = LOWER($1) OR LOWER(role_name) = LOWER($2)`,
          [cleanName, roles[0].name]
        );
        rawPermissions = res.rows;
      } catch {
        const res = await client.query(
          `SELECT module_slug, can_read, can_write, can_delete
           FROM rbac_role_permissions
           WHERE LOWER(role_name) = LOWER($1) OR LOWER(role_name) = LOWER($2)`,
          [cleanName, roles[0].name]
        );
        rawPermissions = res.rows;
      }

      // Return explicitly configured/saved permissions verbatim
      if (rawPermissions.length > 0) {
        if (roles[0].is_system_role || isSysAdmin) {
          const existingSlugs = new Set(rawPermissions.map((p) => p.module_slug.toUpperCase()));
          const missingPerms = AVAILABLE_MODULES.filter((m) => !existingSlugs.has(m.slug)).map((m) =>
            normalizePermissionRow({
              module_slug: m.slug,
              can_read: true,
              can_create: true,
              can_update: true,
              can_write: true,
              can_delete: true,
              can_manage: true,
            }),
          );
          return {
            ...roles[0],
            permissions: [
              ...rawPermissions.map((p) => normalizePermissionRow(p)),
              ...missingPerms,
            ],
          };
        }
        return {
          ...roles[0],
          permissions: rawPermissions.map((p) => normalizePermissionRow(p)),
        };
      }

      // Default fallback only for unconfigured system administrator role
      if (roles[0].is_system_role || isSysAdmin) {
        return {
          ...roles[0],
          permissions: fullAdminPermissions,
        };
      }

      if (upper === 'DOCTOR' || roles[0].name.toUpperCase().includes('DOCTOR')) {
        return {
          ...roles[0],
          permissions: DOCTOR_DEFAULT_PERMISSIONS.map((p) => normalizePermissionRow(p)),
        };
      }

      if (upper === 'PATIENT' || roles[0].name.toUpperCase().includes('PATIENT')) {
        return {
          ...roles[0],
          permissions: PATIENT_DEFAULT_PERMISSIONS.map((p) => normalizePermissionRow(p)),
        };
      }

      return { ...roles[0], permissions: [] };
    } finally {
      client.release();
    }
  },

  /**
   * Resolves what a login role can actually see and do:
   *  1. Super admin / system roles get everything.
   *  2. Any module switched off in Common Modules is hidden.
   *  3. A module the role's portal can configure is visible only when it is on in
   *     that portal's Default Package AND the RBAC role grants it (a mandatory
   *     module falls back to the portal template when there is no grant).
   *  4. Any other module is visible only when the RBAC role explicitly grants it.
   */
  async getEffectiveAccess(roleName?: string | null): Promise<EffectiveAccess> {
    const cleanRole = (roleName ?? '').trim();
    const cacheKey = cleanRole.toUpperCase();
    const cached = effectiveAccessCache.get(cacheKey);
    if (cached && Date.now() - cached.at < EFFECTIVE_ACCESS_TTL_MS) {
      return cached.value;
    }

    const portalType = resolvePortalType(cleanRole);
    const empty: EffectiveAccess = {
      roleName: cleanRole,
      portalType,
      fullAccess: false,
      modules: [],
      permissions: [],
      knownModules: ['DASHBOARD', ...AVAILABLE_MODULES.map((m) => m.slug)],
      disabledModules: [],
    };
    if (!cleanRole) return empty;

    // Locate the RBAC role. Login roles do not always match the RBAC role name exactly
    // (e.g. users stored as `patient` while the RBAC role is `Patients`), so fall back
    // to the role that belongs to the same portal.
    const { rows: roleRows } = await pool.query(
      `SELECT name, is_system_role FROM rbac_roles WHERE LOWER(name) = LOWER($1)`,
      [cleanRole],
    );
    let rbacRole: { name: string; is_system_role: boolean } | undefined = roleRows[0];
    if (!rbacRole && (portalType === 'PATIENT' || portalType === 'DOCTOR')) {
      const { rows: allRoles } = await pool.query(
        `SELECT name, is_system_role FROM rbac_roles ORDER BY created_at ASC`,
      );
      rbacRole = allRoles.find(
        (r: { name: string }) => resolvePortalType(r.name) === portalType,
      );
    }

    if (isSuperAdminRoleName(cleanRole) || Boolean(rbacRole?.is_system_role)) {
      const value: EffectiveAccess = {
        ...empty,
        fullAccess: true,
        permissions: AVAILABLE_MODULES.map((m) =>
          normalizePermissionRow({ module_slug: m.slug, ...FULL_ACCESS_ROW }),
        ),
      };
      effectiveAccessCache.set(cacheKey, { at: Date.now(), value });
      return value;
    }

    const explicit = new Map<string, PermissionInput>();
    if (rbacRole) {
      await ensureGranularPermissionColumns(pool);
      let rows: Array<Partial<PermissionInput> & { module_slug: string }>;
      try {
        const res = await pool.query(
          `SELECT module_slug, can_read, can_write, can_delete, can_create, can_update, can_manage
           FROM rbac_role_permissions WHERE LOWER(role_name) = LOWER($1)`,
          [rbacRole.name],
        );
        rows = res.rows;
      } catch {
        const res = await pool.query(
          `SELECT module_slug, can_read, can_write, can_delete
           FROM rbac_role_permissions WHERE LOWER(role_name) = LOWER($1)`,
          [rbacRole.name],
        );
        rows = res.rows;
      }
      for (const row of rows) {
        const slug = String(row.module_slug || '').trim().toUpperCase();
        if (slug) explicit.set(slug, normalizePermissionRow({ ...row, module_slug: slug }));
      }
    }

    if (!portalConfigsEnsured) {
      await this.ensurePortalModuleConfigs();
    }
    const { rows: configRows } = await pool.query(
      `SELECT portal_type, module_slug, is_mandatory, is_enabled
         FROM portal_module_configs
        WHERE portal_type = 'COMMON' OR portal_type = $1`,
      [portalType ?? 'COMMON'],
    );

    // Common Modules: a module switched off there is hidden from every
    // (non-system) role. A module with no Common row yet counts as on.
    const commonOff = new Set<string>();
    for (const r of configRows) {
      if (r.portal_type === 'COMMON' && !r.is_enabled) commonOff.add(String(r.module_slug).toUpperCase());
    }

    // The role's Default Package (only the modules its portal can configure).
    let modules: EffectiveAccess['modules'] = [];
    const configurable = new Set(portalType ? PORTAL_CONFIGURABLE_MODULES[portalType] : []);
    if (portalType) {
      modules = configRows
        .filter(
          (r: { portal_type: string; module_slug: string }) =>
            r.portal_type === portalType && configurable.has(String(r.module_slug).toUpperCase()),
        )
        .map((r: { module_slug: string; is_mandatory: boolean; is_enabled: boolean }) => ({
          module_slug: String(r.module_slug).toUpperCase(),
          is_mandatory: Boolean(r.is_mandatory),
          is_enabled: Boolean(r.is_mandatory) || Boolean(r.is_enabled),
        }));
    }
    const packageEntry = new Map(modules.map((m) => [m.module_slug, m]));

    // A module is visible only when ALL of these hold:
    //   1. it is on in Common Modules;
    //   2. for a module the role's portal can configure, it is on in that
    //      portal's Default Package (a module on for another portal does not
    //      count);
    //   3. the role has permission for it in its RBAC matrix. A mandatory
    //      Default Package module needs no grant: it uses the portal template.
    // Modules a portal cannot configure, and roles with no portal, keep RBAC
    // as the only per-role rule (plus Common Modules).
    const permissions: PermissionInput[] = [];
    const disabledModules = new Set<string>(commonOff);
    for (const slug of configurable) {
      const entry = packageEntry.get(slug);
      if (!entry?.is_enabled) disabledModules.add(slug);
      if (!entry?.is_enabled || commonOff.has(slug)) continue;
      const rbacRow = explicit.get(slug);
      if (rbacRow && grantsAnything(rbacRow)) {
        permissions.push(normalizePermissionRow({ ...rbacRow, module_slug: slug, can_read: true }));
      } else if (entry.is_mandatory) {
        permissions.push(
          normalizePermissionRow({ ...defaultActionTemplate(portalType!, slug), module_slug: slug, can_read: true }),
        );
      }
      // Enabled in the Default Package but no permission: not visible.
    }
    for (const [slug, row] of explicit) {
      if (configurable.has(slug) || commonOff.has(slug) || !grantsAnything(row)) continue;
      permissions.push(row);
    }

    const value: EffectiveAccess = {
      ...empty,
      modules,
      permissions,
      disabledModules: [...disabledModules].sort(),
    };
    effectiveAccessCache.set(cacheKey, { at: Date.now(), value });
    return value;
  },

  async hasPermission(
    roleName: string,
    moduleSlug: string,
    action: RbacAction,
    alternateSlugs?: string[]
  ): Promise<boolean> {
    const cleanRole = (roleName || '').trim();
    if (!cleanRole || !moduleSlug) return false;

    const access = await this.getEffectiveAccess(cleanRole);
    if (access.fullAccess) return true;

    const targetSlug = moduleSlug.trim().toUpperCase();
    const altSet = new Set((alternateSlugs || []).map((s) => s.trim().toUpperCase()));

    // A module switched off for this login (Common Modules, or the role's
    // Default Package) has no permission row in `access.permissions`, and the
    // doctor fallback below skips it. Only an alternate module the route lists
    // (itself visible) can still open a shared endpoint, as before.
    const disabled = access.disabledModules.includes(targetSlug);

    const perms = access.permissions;
    const direct = perms.find((p) => (p.module_slug || '').trim().toUpperCase() === targetSlug);
    // A configured row on the module itself is authoritative: alternates never widen it.
    if (direct && grantsAnything(direct)) {
      return satisfiesPermissionAction(direct, action);
    }

    if (
      altSet.size > 0 &&
      perms.some(
        (p) =>
          altSet.has((p.module_slug || '').trim().toUpperCase()) &&
          satisfiesPermissionAction(p, action),
      )
    ) {
      return true;
    }

    // Doctors keep read-only access to clinical lookup data (doctor lists, slots, patient
    // names) that their visible screens depend on, even when that module is hidden from
    // their navigation. Any create/update/delete still requires an explicit grant.
    const doctorClinicalModules = [
      'APPOINTMENTS',
      'TODAYS_SCHEDULE',
      'AVAILABILITY',
      'DOCTORS',
      'PATIENTS',
      'PATIENT_TIMELINES',
      'MEDICAL_RECORDS',
      'PRESCRIPTIONS',
      'LOCATIONS',
      'DOCTOR_SUPPORT',
      'CHAT',
      'SUPPORT',
      'REVIEWS',
    ];
    if (
      access.portalType === 'DOCTOR' &&
      action === 'read' &&
      !disabled &&
      doctorClinicalModules.includes(targetSlug)
    ) {
      return true;
    }

    return false;
  },

  async createRole(data: RoleInput) {
    const client = await pool.connect();
    try {
      await ensureGranularPermissionColumns(client);
      await client.query('BEGIN');

      await client.query(
        `INSERT INTO rbac_roles (name, description, is_system_role) VALUES ($1, $2, false)
         ON CONFLICT (name) DO UPDATE SET description = EXCLUDED.description`,
        [data.name, data.description]
      );

      await upsertRolePermissions(client, data.name, data.permissions);

      await client.query('COMMIT');
      invalidateEffectiveAccessCache();
      return this.getRoleByName(data.name);
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  },

  async updateRole(name: string, data: RoleInput) {
    const client = await pool.connect();
    try {
      await ensureGranularPermissionColumns(client);
      await client.query('BEGIN');

      const cleanName = (name || '').trim();
      const { rows: existing } = await client.query(
        `SELECT name, is_system_role FROM rbac_roles WHERE LOWER(name) = LOWER($1)`,
        [cleanName]
      );

      let canonicalName = cleanName;
      if (existing.length > 0) {
        canonicalName = existing[0].name;
        await client.query(`UPDATE rbac_roles SET description = $1 WHERE name = $2`, [
          data.description || '',
          canonicalName,
        ]);
      } else {
        // Self-heal: ensure role exists in rbac_roles before foreign key insertion
        const isSys =
          cleanName.toUpperCase() === 'SUPER_ADMIN' ||
          cleanName.toUpperCase() === 'SYSTEM ADMINISTRATOR';

        await client.query(
          `INSERT INTO rbac_roles (name, description, is_system_role)
           VALUES ($1, $2, $3)
           ON CONFLICT (name) DO UPDATE SET description = EXCLUDED.description`,
          [canonicalName, data.description || '', isSys]
        );
      }

      // Delete old permissions for this role
      await client.query(`DELETE FROM rbac_role_permissions WHERE LOWER(role_name) = LOWER($1)`, [
        canonicalName,
      ]);

      // Persist all module permissions (including explicit false rows)
      await upsertRolePermissions(client, canonicalName, data.permissions);

      await client.query('COMMIT');
      invalidateEffectiveAccessCache();
      return this.getRoleByName(canonicalName);
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  },

  async deleteRole(name: string) {
    const upper = name.trim().toUpperCase();
    if (['ADMIN', 'SUPER_ADMIN', 'DOCTOR', 'PATIENT'].includes(upper)) {
      throw new Error('Built-in system roles cannot be deleted.');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM rbac_role_permissions WHERE LOWER(role_name) = LOWER($1)`, [name]).catch(() => {});
      const res = await client.query(`DELETE FROM rbac_roles WHERE LOWER(name) = LOWER($1) RETURNING name`, [name]);
      if (res.rowCount === 0) {
        await client.query('ROLLBACK');
        throw new NotFoundError('Role not found');
      }
      await client.query('COMMIT');
      invalidateEffectiveAccessCache();
      return true;
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      if (err?.code === '23503') {
        throw new Error('Cannot delete this role because it is currently assigned to one or more users.');
      }
      throw err;
    } finally {
      client.release();
    }
  },

  async ensurePortalModuleConfigs() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS portal_module_configs (
        portal_type TEXT NOT NULL,
        module_slug TEXT NOT NULL,
        is_mandatory BOOLEAN NOT NULL DEFAULT false,
        is_enabled BOOLEAN NOT NULL DEFAULT true,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (portal_type, module_slug)
      )
    `);

    const requiredModules: Array<[string, string, string]> = [
      ['DASHBOARD', 'Dashboard', 'Overview and quick actions'],
      ['DOCTORS', 'Doctors', 'Browse and view doctors'],
      ['AVAILABILITY', 'Availability & Booking', 'View doctor availability and book appointments'],
      ['APPOINTMENTS', 'My Appointments', 'View and manage appointments'],
      ['PRESCRIPTIONS', 'Prescriptions', 'View prescriptions and download PDFs'],
      ['MEDICAL_RECORDS', 'Medical Records', 'View lab reports and medical documents'],
    ];
    for (const [slug, name, description] of requiredModules) {
      await pool.query(
        `INSERT INTO rbac_modules (slug, name, description)
         VALUES ($1, $2, $3)
         ON CONFLICT (slug) DO NOTHING`,
        [slug, name, description],
      );
    }

    const modulesRes = await pool.query(`SELECT slug FROM rbac_modules`);
    const allSlugs: string[] = modulesRes.rows.map((r: { slug: string }) => r.slug);

    const patientMandatory = new Set(['DASHBOARD', 'APPOINTMENTS', 'PRESCRIPTIONS', 'MEDICAL_RECORDS']);
    const patientDefaultEnabled = new Set(['DASHBOARD', 'APPOINTMENTS', 'PRESCRIPTIONS', 'DOCTORS', 'AVAILABILITY', 'MEDICAL_RECORDS']);

    const values: Array<[string, string, boolean, boolean]> = [];
    for (const slug of allSlugs) {
      values.push([
        'PATIENT',
        slug,
        patientMandatory.has(slug),
        patientDefaultEnabled.has(slug),
      ]);
      values.push(['DOCTOR', slug, slug === 'DASHBOARD', true]);
      values.push(['ADMIN', slug, slug === 'DASHBOARD', true]);
      // Common Modules: one row per module, on unless an admin turns it off.
      values.push([COMMON_PORTAL, slug, false, true]);
    }

    // One round trip instead of one per row: the database is remote.
    await pool.query(
      `INSERT INTO portal_module_configs (portal_type, module_slug, is_mandatory, is_enabled)
       SELECT * FROM unnest($1::text[], $2::text[], $3::boolean[], $4::boolean[])
       ON CONFLICT (portal_type, module_slug) DO NOTHING`,
      [values.map((v) => v[0]), values.map((v) => v[1]), values.map((v) => v[2]), values.map((v) => v[3])],
    );
    // Heal older data: a module on in any Default Package must be on in Common.
    await syncCommonFromDefaultPackages(pool);
    portalConfigsEnsured = true;
  },

  async getPortalModuleConfigs() {
    await this.ensurePortalModuleConfigs();
    const modulesRes = await pool.query(`SELECT slug, name, description FROM rbac_modules ORDER BY name ASC`);
    const configsRes = await pool.query(
      `SELECT portal_type, module_slug, is_mandatory, is_enabled
       FROM portal_module_configs
       ORDER BY portal_type, module_slug`,
    );

    const byPortal: Record<
      PortalConfigTarget,
      Array<{ module_slug: string; is_mandatory: boolean; is_enabled: boolean }>
    > = {
      PATIENT: [],
      DOCTOR: [],
      ADMIN: [],
      COMMON: [],
    };

    const configMap = new Map<string, { is_mandatory: boolean; is_enabled: boolean }>();
    for (const row of configsRes.rows) {
      configMap.set(`${row.portal_type}:${row.module_slug}`, {
        is_mandatory: Boolean(row.is_mandatory),
        is_enabled: Boolean(row.is_enabled),
      });
    }

    for (const portalType of [...PORTAL_TYPES, COMMON_PORTAL] as const) {
      for (const mod of modulesRes.rows) {
        const existing = configMap.get(`${portalType}:${mod.slug}`);
        byPortal[portalType].push({
          module_slug: mod.slug,
          is_mandatory: portalType === COMMON_PORTAL ? false : (existing?.is_mandatory ?? false),
          // A module with no Common row yet counts as on (see getEffectiveAccess).
          is_enabled: existing?.is_enabled ?? portalType === COMMON_PORTAL,
        });
      }
    }

    return {
      modules: modulesRes.rows,
      portals: byPortal,
      configurable: {
        ...PORTAL_CONFIGURABLE_MODULES,
        COMMON: modulesRes.rows.map((m: { slug: string }) => m.slug),
      },
    };
  },

  /** Default Modules + effective RBAC permissions for the logged-in user's role. */
  async getMyPortalModules(roleName?: string | null) {
    return this.getEffectiveAccess(roleName);
  },

  /**
   * Saves Common Modules or one role's Default Package, keeping the two in step:
   *  - Default Package save: every module it turns on (or makes mandatory) is
   *    turned on in Common Modules too.
   *  - Common Modules save: a module turned off there is turned off in every
   *    Default Package that has it on. Refused if some package has it mandatory.
   */
  async updatePortalModuleConfigs(
    portalType: PortalConfigTarget,
    items: Array<{ module_slug: string; is_mandatory?: boolean | undefined; is_enabled: boolean }>,
  ) {
    await this.ensurePortalModuleConfigs();
    const isCommon = portalType === COMMON_PORTAL;
    const normalized = items.map((item) => {
      const slug = String(item.module_slug || '').trim().toUpperCase();
      const mandatory = isCommon ? false : Boolean(item.is_mandatory);
      return { slug, mandatory, enabled: mandatory || Boolean(item.is_enabled) };
    });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      if (isCommon) {
        const turnedOff = normalized.filter((i) => !i.enabled).map((i) => i.slug);
        if (turnedOff.length > 0) {
          const { portals, slugs } = configurablePairs();
          const { rows: blocking } = await client.query(
            `SELECT c.portal_type, UPPER(c.module_slug) AS module_slug
               FROM portal_module_configs c
               JOIN unnest($1::text[], $2::text[]) AS p(portal_type, module_slug)
                 ON p.portal_type = c.portal_type AND p.module_slug = UPPER(c.module_slug)
              WHERE c.is_mandatory AND UPPER(c.module_slug) = ANY($3::text[])
              ORDER BY 2, 1`,
            [portals, slugs, turnedOff],
          );
          if (blocking.length > 0) {
            const detail = blocking
              .map((r: { portal_type: string; module_slug: string }) => `${r.module_slug} (${r.portal_type})`)
              .join(', ');
            throw new ValidationError(
              `Cannot turn off modules that are mandatory in a Default Package: ${detail}. ` +
                'Make them optional there first.',
            );
          }
          // Keep the Default Packages in step with Common Modules.
          await client.query(
            `UPDATE portal_module_configs c
                SET is_enabled = false, updated_at = now()
               FROM unnest($1::text[], $2::text[]) AS p(portal_type, module_slug)
              WHERE p.portal_type = c.portal_type AND p.module_slug = UPPER(c.module_slug)
                AND c.is_enabled AND UPPER(c.module_slug) = ANY($3::text[])`,
            [portals, slugs, turnedOff],
          );
        }
      }

      for (const item of normalized) {
        if (!item.slug) continue;
        await client.query(
          `INSERT INTO portal_module_configs (portal_type, module_slug, is_mandatory, is_enabled, updated_at)
           VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (portal_type, module_slug)
           DO UPDATE SET is_mandatory = EXCLUDED.is_mandatory, is_enabled = EXCLUDED.is_enabled, updated_at = now()`,
          [portalType, item.slug, item.mandatory, item.enabled],
        );
      }

      if (!isCommon) {
        await syncCommonFromDefaultPackages(client);
      }

      await client.query('COMMIT');
      invalidateEffectiveAccessCache();
      return this.getPortalModuleConfigs();
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },
};
