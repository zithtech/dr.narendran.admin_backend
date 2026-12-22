import { describe, expect, it, vi } from 'vitest';

vi.mock('@/http/middleware/rbac.middleware.js', () => ({
  requirePermission: (module: string, action: string) => {
    const guard = () => undefined;
    return Object.assign(guard, { rbac: `${module}:${action}` });
  },
}));
vi.mock('@/modules/client_portals/client_portals.controller.js', () => ({
  clientPortalsController: new Proxy({}, { get: () => () => undefined }),
}));

import { clientPortalsRouter } from '@/modules/client_portals/client_portals.routes.js';

interface Layer {
  route?: { path: string; methods: Record<string, boolean>; stack: { handle: { rbac?: string } }[] };
}

function permissionFor(method: string, path: string): string | undefined {
  const layer = (clientPortalsRouter.stack as unknown as Layer[]).find(
    (l) => l.route?.path === path && l.route.methods[method],
  );
  if (!layer?.route) throw new Error(`no route ${method.toUpperCase()} ${path}`);
  return layer.route.stack.map((s) => s.handle.rbac).find(Boolean);
}

describe('client portal routes enforce CLIENT_PORTALS permissions', () => {
  it.each([
    ['get', '/', 'CLIENT_PORTALS:read'],
    ['get', '/available-labs', 'CLIENT_PORTALS:create'],
    ['post', '/', 'CLIENT_PORTALS:create'],
    ['put', '/:id', 'CLIENT_PORTALS:update'],
    ['post', '/:id/reset-password', 'CLIENT_PORTALS:update'],
    ['post', '/:id/resend-invite', 'CLIENT_PORTALS:update'],
    ['delete', '/:id', 'CLIENT_PORTALS:delete'],
  ])('%s %s requires %s', (method, path, expected) => {
    expect(permissionFor(method, path)).toBe(expected);
  });

  it('leaves only the client login endpoints public', () => {
    expect(permissionFor('post', '/auth/login')).toBeUndefined();
    expect(permissionFor('get', '/verify-token/:token')).toBeUndefined();
  });
});
