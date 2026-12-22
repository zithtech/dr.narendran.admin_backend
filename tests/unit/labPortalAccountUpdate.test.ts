import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ calls: [] as { sql: string; params: unknown[] }[] }));

vi.mock('@/db/pool.js', () => {
  const query = vi.fn((sql: string, params: unknown[] = []) => {
    db.calls.push({ sql, params });
    if (sql.includes('FROM labs WHERE id')) return Promise.resolve({ rows: [{ id: 'lab-1' }] });
    if (sql.includes('FROM lab_portal_users WHERE lab_id')) {
      return Promise.resolve({ rows: [{ id: 'portal-1' }] });
    }
    if (sql.includes('UPDATE lab_portal_users')) {
      return Promise.resolve({ rows: [{ id: 'portal-1', status: 'INACTIVE' }] });
    }
    return Promise.resolve({ rows: [] });
  });
  return { pool: { query, connect: () => Promise.resolve({ query, release: vi.fn() }) } };
});

import { ValidationError } from '@/http/errors.js';
import { labPortalService } from '@/modules/lab_portal/lab_portal.service.js';

const update = () => db.calls.find((c) => c.sql.includes('UPDATE lab_portal_users'));
const base = { username: 'citylab', email: 'lab@city.test' };

describe('lab portal account update', () => {
  beforeEach(() => {
    db.calls = [];
  });

  it('keeps the current status when none is sent, so an inactive account stays inactive', async () => {
    await labPortalService.updatePortalAccount('lab-1', base);
    expect(update()?.sql).toContain('status = COALESCE($3, status)');
    expect(update()?.params[2]).toBeNull();
  });

  it('changes the status only to ACTIVE or INACTIVE', async () => {
    await labPortalService.updatePortalAccount('lab-1', { ...base, status: 'INACTIVE' });
    expect(update()?.params[2]).toBe('INACTIVE');

    db.calls = [];
    await labPortalService.updatePortalAccount('lab-1', { ...base, status: ' active ' });
    expect(update()?.params[2]).toBe('ACTIVE');
  });

  it('rejects any other status without saving', async () => {
    for (const status of ['DISABLED', '', 1, true]) {
      db.calls = [];
      await expect(
        labPortalService.updatePortalAccount('lab-1', { ...base, status }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(update()).toBeUndefined();
    }
  });
});
