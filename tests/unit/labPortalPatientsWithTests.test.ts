import {beforeEach, describe, expect, it, vi} from 'vitest';

import {pool} from '../../src/db/pool.js';
import {labPortalService} from '../../src/modules/lab_portal/lab_portal.service.js';

const LAB_ID = '11111111-1111-1111-1111-111111111111';

describe('LabPortalService - getPatientsWithTests', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects an invalid lab id', async () => {
    await expect(
      labPortalService.getPatientsWithTests('not-a-lab'),
    ).rejects.toThrow('Invalid lab ID.');
  });

  it("lists the lab's patients with their test counts, waiting tests first", async () => {
    const query = vi.spyOn(pool, 'query').mockResolvedValue({
      rows: [
        {
          id: '44444444-4444-4444-4444-444444444444',
          name: 'John',
          phone: '8793736457',
          email: null,
          date_of_birth: new Date('1990-02-03T00:00:00Z'),
          gender: 'Male',
          blood_group: 'O+',
          test_count: '6',
          pending_count: '4',
          last_prescribed_at: new Date('2026-11-27T10:00:00Z'),
        },
      ],
    } as never);

    const result = await labPortalService.getPatientsWithTests(LAB_ID);

    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(params).toEqual([LAB_ID]);
    // The same tests as Upcoming Tests: this lab's, or not given to any lab yet.
    expect(sql).toContain('plt.lab_id::text = $1::text OR plt.lab_id IS NULL');
    // A test counts as waiting until a report is uploaded for it.
    expect(sql).toContain('r.prescription_lab_test_id::text = t.id::text');
    expect(sql).toMatch(
      /ORDER BY \(COUNT\(\*\) FILTER[\s\S]*> 0\) DESC,\s*MAX\(t\.created_at\) DESC/,
    );
    expect(result).toEqual([
      {
        id: '44444444-4444-4444-4444-444444444444',
        name: 'John',
        phone: '8793736457',
        email: null,
        dateOfBirth: '1990-02-03',
        gender: 'Male',
        bloodGroup: 'O+',
        testCount: 6,
        pendingCount: 4,
        lastPrescribedAt: '2026-11-27T10:00:00.000Z',
      },
    ]);
  });
});
