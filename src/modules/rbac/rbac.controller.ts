import type { Request, Response } from 'express';
import { z } from 'zod';

import {
  arrayPageAfterDelete,
  arrayRowAfterEdit,
  getParamId,
  handleControllerError,
  sendBadRequest,
  sendCreated,
  sendPagedArray,
  sendSuccess,
  wantsPagedList,
} from '@/shared/index.js';

import { roleListSpec } from './rbac.list.js';
import { rbacService } from './rbac.service.js';

/**
 * Names reserved for platform (master) accounts. A tenant role may not take
 * one: the name grants nothing by itself, but it must not look like it does.
 */
const RESERVED_ROLE_NAMES = new Set(['master-admin', 'master admin', 'master_admin', 'masteradmin']);

export function isReservedRoleName(name: string): boolean {
  return RESERVED_ROLE_NAMES.has(name.trim().toLowerCase().replace(/\s+/g, ' '));
}

const roleSchema = z.object({
  name: z
    .string()
    .min(1, 'Name is required')
    .refine((name) => !isReservedRoleName(name), {
      message: 'This role name is reserved for platform accounts. Choose another name.',
    }),
  description: z.string().optional().default(''),
  permissions: z
    .array(
      z.object({
        module_slug: z.string(),
        can_read: z.boolean().default(false),
        can_write: z.boolean().optional(),
        can_create: z.boolean().optional(),
        can_update: z.boolean().optional(),
        can_delete: z.boolean().default(false),
        can_manage: z.boolean().optional(),
      }),
    )
    .default([]),
});

/** The Roles table's rows: identified by name, which they also carry as `id`. */
async function roleRows() {
  return (await rbacService.getRoles()).map((role) => ({ ...role, id: role.name }));
}

/**
 * After an edit or a delete from the Roles table (it sends its view, `paged=true`): the row
 * or the page it shows now, so it need not load the page again. Null when no view was sent
 * or on failure (the change is saved): the table then reloads.
 */
async function rolesAfterChange(req: Request, editedName: string | null) {
  if (!wantsPagedList(req)) return null;
  try {
    const rows = await roleRows();
    return editedName === null
      ? arrayPageAfterDelete(req, rows, roleListSpec)
      : arrayRowAfterEdit(req, rows, roleListSpec, (r) => r.name, editedName);
  } catch {
    return null;
  }
}

export const rbacController = {
  async getModules(req: Request, res: Response) {
    try {
      const modules = await rbacService.getModules();
      sendSuccess(res, modules);
    } catch (err: unknown) {
      handleControllerError(res, err, 'Failed to fetch modules');
    }
  },

  async getRoles(req: Request, res: Response) {
    if (wantsPagedList(req)) {
      await sendPagedArray(req, res, roleRows, roleListSpec);
      return;
    }
    try {
      const roles = await rbacService.getRoles();
      sendSuccess(res, roles);
    } catch (err: unknown) {
      handleControllerError(res, err, 'Failed to fetch roles');
    }
  },

  async getRole(req: Request, res: Response) {
    try {
      const name = getParamId(req, 'name');
      if (!name) {
        sendBadRequest(res, 'Role name is required');
        return;
      }
      const role = await rbacService.getRoleByName(name);
      sendSuccess(res, role);
    } catch (err: unknown) {
      handleControllerError(res, err, 'Failed to fetch role');
    }
  },

  async createRole(req: Request, res: Response) {
    try {
      const data = roleSchema.parse(req.body);
      const role = await rbacService.createRole(data);
      sendCreated(res, role);
    } catch (err: unknown) {
      handleControllerError(res, err, 'Failed to create role');
    }
  },

  async updateRole(req: Request, res: Response) {
    try {
      const name = getParamId(req, 'name');
      if (!name) {
        sendBadRequest(res, 'Role name is required');
        return;
      }
      const data = roleSchema.parse(req.body);
      const role = await rbacService.updateRole(name, data);
      // The row is found under its name now (a rename changes it); the table replaces the old one.
      const savedName = (role as { name?: unknown } | null)?.name;
      const list = await rolesAfterChange(req, typeof savedName === 'string' ? savedName : data.name.trim());
      sendSuccess(res, list ? { ...role, list } : role);
    } catch (err: unknown) {
      handleControllerError(res, err, 'Failed to update role');
    }
  },

  async deleteRole(req: Request, res: Response) {
    try {
      const name = getParamId(req, 'name');
      if (!name) {
        sendBadRequest(res, 'Role name is required');
        return;
      }
      await rbacService.deleteRole(name);
      const list = await rolesAfterChange(req, null);
      if (list) sendSuccess(res, { list });
      else res.status(204).send();
    } catch (err: unknown) {
      handleControllerError(res, err, 'Failed to delete role');
    }
  },

  async getPortalModules(_req: Request, res: Response) {
    try {
      const data = await rbacService.getPortalModuleConfigs();
      sendSuccess(res, data);
    } catch (err: unknown) {
      handleControllerError(res, err, 'Failed to fetch portal module configurations');
    }
  },

  async getMyPortalModules(req: Request, res: Response) {
    try {
      const data = await rbacService.getMyPortalModules(req.user?.rbacRole || req.user?.role);
      sendSuccess(res, data);
    } catch (err: unknown) {
      handleControllerError(res, err, 'Failed to fetch portal modules');
    }
  },

  async updatePortalModules(req: Request, res: Response) {
    try {
      const rawPortalType = String(req.params['portalType'] ?? '').trim().toUpperCase();
      if (
        rawPortalType !== 'PATIENT' &&
        rawPortalType !== 'DOCTOR' &&
        rawPortalType !== 'ADMIN'
      ) {
        sendBadRequest(res, 'portalType must be PATIENT, DOCTOR, or ADMIN');
        return;
      }
      const parsed = z
        .object({
          modules: z.array(
            z.object({
              module_slug: z.string().min(1),
              is_mandatory: z.boolean().optional(),
              is_enabled: z.boolean(),
            }),
          ),
        })
        .safeParse(req.body);
      if (!parsed.success) {
        sendBadRequest(res, 'Invalid portal module configuration payload');
        return;
      }
      const data = await rbacService.updatePortalModuleConfigs(rawPortalType, parsed.data.modules);
      sendSuccess(res, data);
    } catch (err: unknown) {
      handleControllerError(res, err, 'Failed to update portal module configurations');
    }
  },
};
