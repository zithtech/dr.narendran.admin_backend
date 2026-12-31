import type { PoolClient } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('@/db/pool.js', () => ({ pool: { connect } }));

import { patientReferralsRepository } from '@/modules/patient_referrals/patientReferrals.repository.js';
import {
  createPatientReferralSchema,
  updatePatientReferralSchema,
} from '@/modules/patient_referrals/patientReferrals.schema.js';
import { PrescriptionTemplatesService } from '@/modules/prescription_templates/prescription_templates.service.js';

const PATIENT = '11111111-1111-4111-8111-111111111111';
const DOCTOR = '22222222-2222-4222-8222-222222222222';
const RX = '33333333-3333-4333-8333-333333333333';
const NEW_ID = '44444444-4444-4444-8444-444444444444';

/** A client whose query() answers in order, recording each call. */
function fakeClient(answers: ({ rows?: unknown[]; rowCount?: number } | Error)[]) {
  const calls: { sql: string; values: unknown[] | undefined }[] = [];
  const client = {
    query: vi.fn((sql: string, values?: unknown[]) => {
      calls.push({ sql, values });
      const next = answers.shift() ?? { rows: [] };
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve({ rows: next.rows ?? [], rowCount: next.rowCount ?? next.rows?.length ?? 0 });
    }),
    release: vi.fn(),
  };
  return { client: client as unknown as PoolClient & typeof client, calls };
}

describe('patient referral schema', () => {
  it('needs a typed name for an outside specialist and a chosen record otherwise', () => {
    expect(
      createPatientReferralSchema.safeParse({ target_type: 'OTHER', reason: 'Tooth pain' }).success,
    ).toBe(false);
    expect(
      createPatientReferralSchema.safeParse({ target_type: 'DOCTOR', reason: 'Tooth pain' }).success,
    ).toBe(false);
    const ok = createPatientReferralSchema.parse({
      target_type: 'OTHER',
      target_name: ' Dr. Dental ',
      reason: 'Tooth pain',
      specialty: '',
    });
    expect(ok).toMatchObject({ target_name: 'Dr. Dental', urgency: 'ROUTINE', specialty: null });
  });

  it('refuses an empty update and an unknown status', () => {
    expect(updatePatientReferralSchema.safeParse({}).success).toBe(false);
    expect(updatePatientReferralSchema.safeParse({ status: 'DONE' }).success).toBe(false);
    expect(updatePatientReferralSchema.parse({ status: 'CANCELLED' })).toEqual({ status: 'CANCELLED' });
  });
});

describe('patientReferralsRepository', () => {
  beforeEach(() => connect.mockReset());

  it('lists no referrals on a prescription when the table has not been created yet', async () => {
    const missing = Object.assign(new Error('relation "patient_referrals" does not exist'), { code: '42P01' });
    const { client } = fakeClient([missing]);
    await expect(patientReferralsRepository.listByPrescription(client, RX)).resolves.toEqual([]);
  });

  it('keeps the linked doctor name and links the prescription of the same patient', async () => {
    const { client, calls } = fakeClient([
      { rows: [{ id: PATIENT }] }, // patient
      { rowCount: 1 }, // prescription belongs to the patient
      { rows: [{ name: 'Dr. Smile' }] }, // target doctor
      { rows: [] }, // signed-in user is not a doctor
      { rows: [{ id: NEW_ID }] }, // insert
      { rows: [{ id: NEW_ID, target_name: 'Dr. Smile' }] }, // read back
    ]);
    connect.mockResolvedValue(client);

    const saved = await patientReferralsRepository.create(
      PATIENT,
      createPatientReferralSchema.parse({
        target_type: 'DOCTOR',
        target_id: DOCTOR,
        reason: 'Dental review',
        prescription_id: RX,
      }),
      'not-a-uuid',
    );

    expect(saved).toMatchObject({ id: NEW_ID, target_name: 'Dr. Smile' });
    const insert = calls[4]!;
    expect(insert.sql).toContain('INSERT INTO patient_referrals');
    expect(insert.values).toEqual([
      PATIENT, RX, null, 'DOCTOR', DOCTOR, null, null, 'Dr. Smile', null, 'Dental review', 'ROUTINE', null, null, null,
    ]);
    expect(client.release).toHaveBeenCalled();
  });

  it('refuses a prescription of another patient', async () => {
    const { client } = fakeClient([{ rows: [{ id: PATIENT }] }, { rowCount: 0 }]);
    connect.mockResolvedValue(client);
    await expect(
      patientReferralsRepository.create(
        PATIENT,
        createPatientReferralSchema.parse({
          target_type: 'OTHER',
          target_name: 'Dr. Dental',
          reason: 'Review',
          prescription_id: RX,
        }),
        undefined,
      ),
    ).rejects.toThrow('That prescription does not belong to this patient');
  });
});

describe('referrals on the printed prescription', () => {
  const context = (template: string) => ({
    hospital: {},
    doctor: { name: 'Dr. A' },
    patient: {},
    prescription: {
      medicines: [],
      lab_tests: [],
      referrals: [{ name: 'Dr. Smile', specialty: 'Dentistry', place: 'City Dental', reason: 'Tooth pain', urgency: 'SOON' }],
    },
    template,
  });

  it('adds the section to a template saved before referrals existed', () => {
    const html = PrescriptionTemplatesService.resolveTemplate(
      '<html><body><table class="rx-medicine-table"><tr><td>x</td></tr></table><p>Sign</p></body></html>',
      context(''),
    );
    expect(html).toContain('Referrals:');
    expect(html).toContain('Dr. Smile');
    expect(html).toContain('Dentistry · City Dental');
    expect(html).toContain('Soon');
    expect(html.indexOf('rx-referral-table')).toBeGreaterThan(html.indexOf('rx-medicine-table'));
    expect(html.indexOf('rx-referral-table')).toBeLessThan(html.indexOf('Sign'));
  });

  it('uses the {{referrals}} placeholder when the template has one, and adds nothing more', () => {
    const html = PrescriptionTemplatesService.resolveTemplate(
      '<div>{{#referrals}}<h3>Refer</h3>{{referrals}}{{/referrals}}</div>',
      context(''),
    );
    expect(html).toContain('<h3>Refer</h3>');
    expect(html.match(/rx-referral-table/g)).toHaveLength(1);
    expect(html).not.toContain('Referrals:');
  });

  it('prints nothing when the prescription has no referrals', () => {
    const html = PrescriptionTemplatesService.resolveTemplate('<div>{{#referrals}}X{{/referrals}}</div>', {
      prescription: { medicines: [], lab_tests: [] },
    });
    expect(html).toBe('<div></div>');
  });
});
