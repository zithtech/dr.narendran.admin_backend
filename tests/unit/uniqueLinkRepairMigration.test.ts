import type {MigrationBuilder} from 'node-pg-migrate';
import {describe, expect, it} from 'vitest';

import * as original from '../../migrations/1805000000000_unique_user_account_links.js';
import * as mainRepair from '../../migrations/1805200000000_repair_unique_user_account_links.js';
import * as tenantRepair from '../../migrations-tenant/1790575606650_repair_unique_user_account_links.js';

async function sqlOf(
  m: {
    up: (p: MigrationBuilder) => void | Promise<void>;
    down: (p: MigrationBuilder) => void | Promise<void>;
  },
  direction: 'up' | 'down',
) {
  const out: string[] = [];
  await m[direction]({
    sql: (s: string) => out.push(s),
  } as unknown as MigrationBuilder);
  return out.join('\n');
}

describe('unique account-link repair migration', () => {
  it('runs the same SQL on the main and on tenant databases', async () => {
    expect(await sqlOf(tenantRepair, 'up')).toBe(await sqlOf(mainRepair, 'up'));
    expect(await sqlOf(tenantRepair, 'down')).toBe(
      await sqlOf(mainRepair, 'down'),
    );
  });

  it('uses its own index name, so rolling it back never drops an older index', async () => {
    expect(await sqlOf(mainRepair, 'up')).toContain("'_user_account_link'");
    expect(await sqlOf(mainRepair, 'down')).not.toMatch(/user_account_id\b/);
    expect(await sqlOf(original, 'down')).toContain(
      'uq_doctors_user_account_id',
    );
  });

  it('leaves the original migration as first released (databases that ran it never rerun it)', async () => {
    const up = await sqlOf(original, 'up');
    expect(up).toContain('i.indisunique');
    expect(up).toContain('i.indnatts = 1');
    expect(up).not.toContain('indisvalid');
  });
});
