import type {Request, Response} from 'express';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const {query, listPatientAdmissions} = vi.hoisted(() => ({
  query: vi.fn(),
  listPatientAdmissions: vi.fn(),
}));

vi.mock('@/db/pool.js', () => ({pool: {query, connect: vi.fn()}}));
vi.mock('@/modules/bed_bookings/bed_bookings.service.js', () => ({
  bedBookingsService: {listPatientAdmissions},
}));

import {ForbiddenError} from '@/http/errors.js';
import {patientPortalController} from '@/modules/patient_portal/patient_portal.controller.js';
import {
  admissionNumber,
  patientAdmissionsService,
} from '@/modules/patient_portal/patientAdmissions.service.js';

const USER = 'u1';
const TENANT = 't1';
const at = (iso: string) => new Date(iso);

const booking = (over: Record<string, unknown> = {}) => ({
  id: '316c988f-0000-4000-8000-000000000001',
  booking_status: 'Active',
  patient_id: 'p1',
  patient_name: 'Asha',
  patient_code: 'PAT1',
  hospital_name: 'City Hospital',
  branch_name: 'North',
  ward_name: 'General Ward',
  room_number: '102',
  room_name: 'ICU room',
  room_type: 'ICU',
  floor: '1st floor',
  bed_number: 'B3',
  bed_name: null,
  bed_type: 'ICU',
  admission_date: at('2026-12-10T10:00:00Z'),
  admitted_at: at('2026-12-10T10:00:00Z'),
  admission_type: 'Emergency',
  admission_reason: 'Fever',
  attending_doctor_name: 'Dr. Rao',
  assigned_nurse_name: 'Meena',
  assigned_nurse_role: 'Senior Nurse',
  assigned_nurse_phone: '9876500000',
  department: 'Medicine',
  discharge_requested_at: null,
  discharge_planned_date: null,
  discharge_reason: null,
  discharge_date: null,
  cancel_reason: null,
  cancelled_at: null,
  // Staff-only details the patient must not get.
  remarks: 'Difficult family',
  created_by_name: 'Nurse Mala',
  created_at: at('2026-12-10T10:00:00Z'),
  events: [
    {
      id: 'e1',
      event_type: 'Admitted',
      reason: null,
      performed_by_name: 'Nurse Mala',
      occurred_at: at('2026-12-10T10:00:00Z'),
    },
    {
      id: 'e2',
      event_type: 'Transferred',
      reason: 'Needs oxygen',
      performed_by_name: 'Nurse Mala',
      occurred_at: at('2026-12-11T09:00:00Z'),
      from_ward_name: 'General Ward',
      from_room_number: '101',
      from_bed_number: 'B1',
      to_ward_name: 'General Ward',
      to_room_number: '102',
      to_bed_number: 'B3',
    },
  ],
  assignments: [
    {
      id: 'a1',
      started_at: at('2026-12-10T10:00:00Z'),
      ended_at: at('2026-12-11T09:00:00Z'),
      end_reason: 'Transferred',
      ward_name: 'General Ward',
      room_number: '101',
      bed_number: 'B1',
      created_by_name: 'Nurse Mala',
    },
    {
      id: 'a2',
      started_at: at('2026-12-11T09:00:00Z'),
      ended_at: null,
      end_reason: null,
      ward_name: 'General Ward',
      room_number: '102',
      bed_number: 'B3',
    },
  ],
  ...over,
});

beforeEach(() => {
  query.mockReset();
  listPatientAdmissions.mockReset();
});

describe('my admission', () => {
  it('reads only the patient record linked to the login', async () => {
    query.mockResolvedValue({
      rows: [{id: 'p1', tenant_id: TENANT, name: 'Asha', patient_code: 'PAT1'}],
    });
    listPatientAdmissions.mockResolvedValue([]);
    const result = await patientAdmissionsService.getMyAdmissions(USER);

    expect(query.mock.calls[0]![1]).toEqual([USER]);
    expect(query.mock.calls[0]![0]).toContain(
      'WHERE user_account_id = $1 OR id = $1',
    );
    expect(listPatientAdmissions).toHaveBeenCalledWith(TENANT, 'p1');
    expect(result).toEqual({
      patient: {name: 'Asha', patient_code: 'PAT1'},
      current: null,
      history: [],
    });
  });

  it('shows nothing to a login with no patient record', async () => {
    query.mockResolvedValue({rows: []});
    await expect(
      patientAdmissionsService.getMyAdmissions(USER),
    ).resolves.toEqual({
      patient: null,
      current: null,
      history: [],
    });
    expect(listPatientAdmissions).not.toHaveBeenCalled();
  });

  it('splits the open admission from earlier ones, with transfers and bed stays', async () => {
    query.mockResolvedValue({
      rows: [{id: 'p1', tenant_id: TENANT, name: 'Asha', patient_code: 'PAT1'}],
    });
    listPatientAdmissions.mockResolvedValue([
      booking({
        id: 'aaaaaaaa-0000-4000-8000-000000000002',
        booking_status: 'Discharged',
        admission_date: at('2026-11-01T10:00:00Z'),
        discharge_reason: 'Recovered',
        discharge_date: at('2026-11-05T10:00:00Z'),
        events: [],
        assignments: [],
      }),
      booking(),
    ]);
    const {current, history} =
      await patientAdmissionsService.getMyAdmissions(USER);

    expect(current).toMatchObject({
      admission_number: 'ADM-316C988F',
      status_label: 'Admitted',
      room: '102 · ICU room',
      bed: 'B3',
      attending_doctor_name: 'Dr. Rao',
      assigned_nurse: {name: 'Meena', role: 'Senior Nurse'},
    });
    // The nurse's contact details stay with the hospital.
    expect(JSON.stringify(current)).not.toContain('9876500000');
    expect(current!.transfers).toEqual([
      {
        id: 'e2',
        at: at('2026-12-11T09:00:00Z'),
        reason: 'Needs oxygen',
        from: {ward: 'General Ward', room: '101', bed: 'B1'},
        to: {ward: 'General Ward', room: '102', bed: 'B3'},
      },
    ]);
    expect(current!.bed_stays.map(s => s.bed)).toEqual(['B1', 'B3']);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      status_label: 'Discharged',
      discharge: {
        reason: 'Recovered',
        discharged_at: at('2026-11-05T10:00:00Z'),
      },
    });

    // Staff-only details are not sent to the patient.
    const sent = JSON.stringify({current, history});
    expect(sent).not.toContain('Difficult family');
    expect(sent).not.toContain('Nurse Mala');
  });

  it('keeps a scheduled discharge open, with the patient still in the bed', async () => {
    query.mockResolvedValue({
      rows: [{id: 'p1', tenant_id: TENANT, name: 'Asha', patient_code: 'PAT1'}],
    });
    listPatientAdmissions.mockResolvedValue([
      booking({
        booking_status: 'DischargeRequested',
        discharge_requested_at: at('2026-12-12T08:00:00Z'),
        discharge_planned_date: at('2026-12-13T10:00:00Z'),
        discharge_reason: 'Recovering well',
      }),
    ]);
    const {current, history} =
      await patientAdmissionsService.getMyAdmissions(USER);
    expect(current).toMatchObject({
      status_label: 'Discharge scheduled',
      bed: 'B3',
      discharge: {
        planned_date: at('2026-12-13T10:00:00Z'),
        discharged_at: null,
      },
    });
    expect(history).toEqual([]);
  });

  it('shows the admission number the hospital gave the admission', async () => {
    query.mockResolvedValue({
      rows: [{id: 'p1', tenant_id: TENANT, name: 'Asha', patient_code: 'PAT1'}],
    });
    listPatientAdmissions.mockResolvedValue([
      booking({admission_number: 'ADM-2026-00007'}),
    ]);
    const {current} = await patientAdmissionsService.getMyAdmissions(USER);
    expect(current?.admission_number).toBe('ADM-2026-00007');
  });

  it('falls back to a stable short number for an admission not yet numbered', () => {
    expect(admissionNumber('316c988f-1234-4000-8000-000000000001')).toBe(
      'ADM-316C988F',
    );
  });

  it('is only for patient logins, whose own record it reads', async () => {
    const res = {json: vi.fn(), setHeader: vi.fn()} as unknown as Response;
    const staff = {
      user: {id: 'staff1', role: 'admin', rbacRole: 'Nurse'},
    } as Request;
    await expect(
      patientPortalController.getMyAdmissions(staff, res),
    ).rejects.toThrow(ForbiddenError);

    query.mockResolvedValue({rows: []});
    // A patient id in the request is ignored: the login decides whose admissions are read.
    const patient = {
      user: {id: USER, role: 'patient', rbacRole: 'Patient'},
      query: {patient_id: 'someone-else'},
      params: {id: 'someone-else'},
    } as unknown as Request;
    await patientPortalController.getMyAdmissions(patient, res);
    expect(query.mock.calls[0]![1]).toEqual([USER]);
    expect(res.setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'private, no-store',
    );
  });
});
