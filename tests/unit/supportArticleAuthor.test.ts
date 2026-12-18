import { beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn());
vi.mock('@/db/pool.js', () => ({ pool: { query } }));

import { supportRepository } from '@/modules/support/support.repository.js';

const lastCall = () => query.mock.lastCall as [string, unknown[]];

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [{ id: 'a1' }] });
});

describe('knowledge article author', () => {
  it('is stored on create only when the login is an admin_users account', async () => {
    await supportRepository.createArticle({ title: 'T', category: 'C', content: 'Body', createdBy: 'staff-1' });
    const [sql, values] = lastCall();
    expect(sql.match(/\(SELECT id FROM admin_users WHERE id = \$8\)/g)).toHaveLength(2);
    expect(values[7]).toBe('staff-1');
  });

  it('is stored on update only when the login is an admin_users account', async () => {
    await supportRepository.updateArticle('a1', { title: 'T', updatedBy: 'staff-1' });
    const [sql, values] = lastCall();
    expect(sql).toContain('updated_by = (SELECT id FROM admin_users WHERE id = $3)');
    expect(values).toEqual(['a1', 'T', 'staff-1']);
  });
});
