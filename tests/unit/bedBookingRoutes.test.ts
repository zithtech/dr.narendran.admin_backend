import type {Request, RequestHandler, Response} from 'express';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const {mockQuery} = vi.hoisted(() => ({mockQuery: vi.fn()}));

vi.mock('@/db/pool.js', () => ({
  pool: {query: mockQuery, connect: vi.fn()},
}));

import {ForbiddenError} from '@/http/errors.js';
import {bedBookingsRouter} from '@/modules/bed_bookings/bed_bookings.routes.js';
import {
  invalidateEffectiveAccessCache,
  type PermissionInput,
  rbacService,
} from '@/modules/rbac/rbac.service.js';

type Grant = Partial<Omit<PermissionInput, 'module_slug'>>;

function withBedBooking(grant: Grant) {
  vi.spyOn(rbacService, 'getEffectiveAccess').mockResolvedValue({
    roleName: 'Ward Clerk',
    portalType: null,
    fullAccess: false,
    modules: [],
    knownModules: [],
    disabledModules: [],
    permissions: [
      {
        module_slug: 'BED_BOOKINGS',
        can_read: true,
        can_write: false,
        can_create: false,
        can_update: false,
        can_delete: false,
        can_manage: false,
        ...grant,
      },
    ],
  });
}

interface Layer {
  route?: {
    path: string;
    methods: Record<string, boolean>;
    stack: {handle: RequestHandler}[];
  };
}

/** The permission guard of a route: its first handler. */
function guardOf(method: string, path: string): RequestHandler {
  const layer = (bedBookingsRouter.stack as unknown as Layer[]).find(
    l => l.route?.path === path && l.route.methods[method],
  );
  if (!layer?.route) throw new Error(`No ${method} ${path} route`);
  return layer.route.stack[0]!.handle;
}

async function run(guard: RequestHandler): Promise<unknown> {
  const next = vi.fn();
  const req = {
    headers: {},
    query: {},
    user: {
      id: 'u-1',
      email: 'clerk@clinic.test',
      role: 'staff',
      rbacRole: 'Ward Clerk',
    },
  } as unknown as Request;
  guard(req, {} as Response, next);
  await vi.waitFor(() => expect(next).toHaveBeenCalled());
  return next.mock.calls[0]?.[0];
}

describe('Bed Booking routes', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockQuery.mockReset();
    invalidateEffectiveAccessCache();
  });

  it('lists patients to pick for staff who may correct an admission, not only create one', async () => {
    const patients = guardOf('get', '/patients');

    withBedBooking({can_update: true});
    expect(await run(patients)).toBeUndefined();

    invalidateEffectiveAccessCache();
    withBedBooking({can_create: true});
    expect(await run(patients)).toBeUndefined();

    // Reading admissions alone is not enough to see the patients to admit.
    invalidateEffectiveAccessCache();
    withBedBooking({});
    expect(await run(patients)).toBeInstanceOf(ForbiddenError);
  });

  it('still needs Update to correct an admission', async () => {
    withBedBooking({can_create: true});
    expect(await run(guardOf('put', '/:id'))).toBeInstanceOf(ForbiddenError);
  });
});
