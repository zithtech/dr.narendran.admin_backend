import { beforeEach, describe, expect, it, vi } from 'vitest';

const { client } = vi.hoisted(() => ({
  client: { query: vi.fn(), release: vi.fn() },
}));
vi.mock('@/db/pool.js', () => ({
  pool: { connect: () => Promise.resolve(client) },
}));

import { phoneKeySql } from '@/lib/phone.js';
import { prescriptionsService } from '@/modules/prescriptions/prescriptions.service.js';

const rx = { patient_id: 'pat-1' } as Parameters<
  typeof prescriptionsService.canAccessPrescription
>[2];

beforeEach(() => {
  vi.resetAllMocks();
  client.query.mockResolvedValue({ rows: [] });
});

/* The SQL itself is checked against Postgres by hand (the suite has no
   database); these pin which rule the fallback query uses. */
describe('canAccessPrescription phone fallback', () => {
  it('compares country-aware phone keys, never the last 10 digits', async () => {
    await prescriptionsService.canAccessPrescription('acc-1', 'patient', rx);

    const fallback = String(client.query.mock.calls[1]?.[0]);
    expect(fallback).toContain(`${phoneKeySql('pat.phone')} = ${phoneKeySql('ua.username')}`);
    expect(fallback).toContain(`${phoneKeySql('pat.phone')} = ${phoneKeySql('u.phone')}`);
    expect(fallback).not.toMatch(/10\)\s*=\s*RIGHT\(/i);
  });

  it('skips the fallback for a login already linked to a patient', async () => {
    await prescriptionsService.canAccessPrescription('acc-1', 'patient', rx);

    expect(String(client.query.mock.calls[1]?.[0])).toMatch(
      /NOT EXISTS \(\s*SELECT 1 FROM patients linked\s+WHERE linked\.user_account_id::text = \$2/,
    );
  });

  it('denies when neither the link nor the fallback matches', async () => {
    await expect(
      prescriptionsService.canAccessPrescription('acc-1', 'patient', rx),
    ).resolves.toBe(false);
    expect(client.release).toHaveBeenCalled();
  });
});
