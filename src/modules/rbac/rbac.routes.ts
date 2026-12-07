import { createApiRouter, requireAuth, requirePermission } from '@/shared/index.js';

import { rbacController } from './rbac.controller.js';

export const rbacRouter = createApiRouter();

rbacRouter.get('/modules', rbacController.getModules);
rbacRouter.get(
  '/roles',
  requirePermission('ROLES', 'read', ['CLIENT_PORTALS', 'USERS']),
  rbacController.getRoles,
);
rbacRouter.get('/roles/:name', rbacController.getRole);
rbacRouter.post('/roles', requirePermission('ROLES', 'create'), rbacController.createRole);
rbacRouter.put('/roles/:name', requirePermission('ROLES', 'update'), rbacController.updateRole);
rbacRouter.delete('/roles/:name', requirePermission('ROLES', 'delete'), rbacController.deleteRole);

rbacRouter.get('/portal-modules/me', requireAuth, rbacController.getMyPortalModules);
rbacRouter.get(
  '/portal-modules',
  requirePermission('ROLES', 'read', ['SETTINGS']),
  rbacController.getPortalModules,
);
rbacRouter.put(
  '/portal-modules/:portalType',
  requirePermission('ROLES', 'update', ['SETTINGS']),
  rbacController.updatePortalModules,
);
