import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockQuery, mockRelease, mockConnect } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockRelease: vi.fn(),
  mockConnect: vi.fn(),
}));

vi.mock('@/db/pool.js', () => ({
  pool: {
    query: mockQuery,
    connect: mockConnect,
  },
}));

vi.mock('@/modules/doctors/doctors.service.js', () => ({
  doctorsService: {
    getAllDoctors: vi.fn(),
    getDoctorById: vi.fn(),
  },
}));

vi.mock('@/modules/appointments/appointments.service.js', () => ({
  getSlots: vi.fn(),
  createAppointment: vi.fn(),
  cancelAppointment: vi.fn(),
  rescheduleAppointment: vi.fn(),
}));

vi.mock('@/modules/appointments/appointments.repository.js', () => ({
  getSlotById: vi.fn(),
}));

vi.mock('@/modules/prescriptions/prescriptions.service.js', () => ({
  prescriptionsService: {
    getPrescriptions: vi.fn(),
    getPrescriptionById: vi.fn(),
    canAccessPrescription: vi.fn(),
  },
}));

import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@/http/errors.js';
import * as appointmentsRepo from '@/modules/appointments/appointments.repository.js';
import * as appointmentsService from '@/modules/appointments/appointments.service.js';
import { doctorsService } from '@/modules/doctors/doctors.service.js';
import { patientPortalController } from '@/modules/patient_portal/patient_portal.controller.js';
import { patientPortalService } from '@/modules/patient_portal/patient_portal.service.js';
import { prescriptionsService } from '@/modules/prescriptions/prescriptions.service.js';
import { PATIENT_DEFAULT_PERMISSIONS, rbacService } from '@/modules/rbac/rbac.service.js';

const DOCTOR_UUID = '11111111-1111-4111-8111-111111111111';
const PATIENT_USER_UUID = '22222222-2222-4222-8222-222222222222';
const SLOT_UUID = '33333333-3333-4333-8333-333333333333';

function getFutureDateKey(daysAhead = 2): string {
  const dt = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000);
  return dt.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

describe('Patient Portal RBAC, Doctor Listing, Slots & Appointment Booking', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockQuery.mockReset();
    mockRelease.mockReset();
    mockConnect.mockReset();
    mockConnect.mockResolvedValue({
      query: mockQuery,
      release: mockRelease,
    });
  });

  describe('RBAC PATIENT role configuration', () => {
    it('returns PATIENT default permissions without affecting DOCTOR or ADMIN defaults', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const patientRole = await rbacService.getRoleByName('PATIENT');
      expect(patientRole.name).toBe('PATIENT');
      expect(patientRole.is_system_role).toBe(false);
      expect(patientRole.permissions).toEqual(PATIENT_DEFAULT_PERMISSIONS);

      const slugs = patientRole.permissions.map((p: { module_slug: string }) => p.module_slug);
      expect(slugs).toContain('DOCTORS');
      expect(slugs).toContain('AVAILABILITY');
      expect(slugs).toContain('APPOINTMENTS');

      const docsPerm = patientRole.permissions.find((p: { module_slug: string }) => p.module_slug === 'DOCTORS');
      expect(docsPerm?.can_read).toBe(true);
      expect(docsPerm?.can_create).toBe(false);
      expect(docsPerm?.can_delete).toBe(false);

      const apptPerm = patientRole.permissions.find((p: { module_slug: string }) => p.module_slug === 'APPOINTMENTS');
      expect(apptPerm?.can_read).toBe(true);
      expect(apptPerm?.can_create).toBe(true);
      expect(apptPerm?.can_update).toBe(true);
      expect(apptPerm?.can_delete).toBe(false);
    });

    it('lists a role an admin created named "Patient", and no longer injects a default PATIENT', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [] }) // rbac_roles
        .mockResolvedValueOnce({ rows: [] }); // rbac_role_permissions
      const empty = (await rbacService.getRoles()).map((r) => r.name.toUpperCase());
      expect(empty).toContain('ADMIN');
      expect(empty).toContain('DOCTOR');
      expect(empty).not.toContain('PATIENT');

      mockQuery.mockReset();
      mockQuery
        .mockResolvedValueOnce({
          rows: [{ name: 'Patient', description: 'Patients', is_system_role: false, created_at: new Date() }],
        })
        .mockResolvedValueOnce({
          rows: [{ role_name: 'Patient', module_slug: 'DOCTORS', can_read: true }],
        });
      const listed = (await rbacService.getRoles()).map((r) => r.name);
      expect(listed).toContain('Patient');
    });

    it('createRole refuses a name that already exists in any letter case instead of overwriting it', async () => {
      mockQuery.mockImplementation((sql: string) => {
        if (sql.includes('WHERE LOWER(name) = LOWER($1)')) return Promise.resolve({ rows: [{ name: 'Patient' }] });
        return Promise.resolve({ rows: [] });
      });
      await expect(
        rbacService.createRole({ name: 'PATIENT', description: '', permissions: [] }),
      ).rejects.toBeInstanceOf(ConflictError);
      const sqls = mockQuery.mock.calls.map((c) => String(c[0]));
      expect(sqls.some((q) => /INSERT INTO rbac_roles/.test(q))).toBe(false);
      expect(sqls).toContain('ROLLBACK');
    });
  });

  describe('Doctor listing (active only)', () => {
    it('lists doctors by status only, ignoring the legacy is_active flag', async () => {
      vi.mocked(doctorsService.getAllDoctors).mockResolvedValue([
        {
          id: DOCTOR_UUID,
          name: 'Dr. Active One',
          specialty: 'Oncology',
          clinic: 'Main Hospital',
          rating: '4.9',
          reviews: '10',
          experience: '10+ years exp.',
          degrees: 'MBBS, MD',
          languages: 'English',
          fee: '800',
          initials: 'AO',
          bio: 'Bio',
          hospitals: [],
          status: 'ACTIVE',
          is_active: true,
        },
        {
          id: 'doc-inactive-1',
          name: 'Dr. Inactive Status',
          specialty: 'Oncology',
          clinic: 'Main Hospital',
          rating: '4.5',
          reviews: '2',
          experience: '5+ years exp.',
          degrees: 'MBBS',
          languages: 'English',
          fee: '600',
          initials: 'IS',
          bio: 'Bio',
          hospitals: [],
          status: 'INACTIVE',
          is_active: true,
        },
        {
          id: 'doc-stale-flag',
          name: 'Dr. Stale Flag',
          specialty: 'Cardiology',
          clinic: 'Main Hospital',
          rating: '4.8',
          reviews: '3',
          experience: '8+ years exp.',
          degrees: 'MBBS',
          languages: 'English',
          fee: '700',
          initials: 'DF',
          bio: 'Bio',
          hospitals: [],
          status: 'ACTIVE',
          is_active: false,
        },
      ]);

      const result = await patientPortalService.getActiveDoctors();
      expect(result.map((d) => d.name)).toEqual(['Dr. Active One', 'Dr. Stale Flag']);
    });
  });

  describe('Doctor slots & appointment booking validations', () => {
    const activeDoc = {
      id: DOCTOR_UUID,
      user_account_id: DOCTOR_UUID,
      name: 'Dr. Narendran',
      specialty: 'Medical Oncology',
      clinic: 'Adyar Clinic',
      rating: '5.0',
      reviews: '12',
      experience: '15+ years exp.',
      degrees: 'MBBS, DM',
      languages: 'English, Tamil',
      fee: '800',
      initials: 'DR',
      bio: 'Bio',
      hospitals: [],
      status: 'ACTIVE',
      is_active: true,
    };

    it('rejects getActiveDoctorById when doctor is inactive', async () => {
      vi.mocked(doctorsService.getDoctorById).mockResolvedValue({
        ...activeDoc,
        status: 'INACTIVE',
      });

      await expect(patientPortalService.getActiveDoctorById(DOCTOR_UUID)).rejects.toThrow(NotFoundError);
    });

    it('marks past slots as isPast and subtracts them from availableCount', async () => {
      vi.mocked(doctorsService.getDoctorById).mockResolvedValue(activeDoc);
      mockQuery.mockResolvedValueOnce({ rows: [] }); // doctor_locations

      const pastDate = '2020-01-01';
      const futureDate = getFutureDateKey(3);

      vi.mocked(appointmentsService.getSlots).mockResolvedValue({
        doctor: { userId: DOCTOR_UUID, fullName: 'Dr. Narendran' },
        summaries: [
          {
            date: pastDate,
            dayName: 'Wed',
            dayNumber: 1,
            availableCount: 1,
            isDoctorAvailable: true,
            slots: [
              {
                id: 'past-slot',
                doctorId: DOCTOR_UUID,
                slotTime: `${pastDate}T09:00:00`,
                session: 'morning',
                maxCapacity: 1,
                isBooked: false,
                start_time: '09:00:00',
                end_time: '09:30:00',
              },
            ],
          },
          {
            date: futureDate,
            dayName: 'Fri',
            dayNumber: 10,
            availableCount: 2,
            isDoctorAvailable: true,
            slots: [
              {
                id: 'future-booked',
                doctorId: DOCTOR_UUID,
                slotTime: `${futureDate}T10:00:00`,
                session: 'morning',
                maxCapacity: 1,
                isBooked: true,
                start_time: '10:00:00',
                end_time: '10:30:00',
              },
              {
                id: 'future-free',
                doctorId: DOCTOR_UUID,
                slotTime: `${futureDate}T10:30:00`,
                session: 'morning',
                maxCapacity: 1,
                isBooked: false,
                start_time: '10:30:00',
                end_time: '11:00:00',
              },
            ],
          },
        ],
      });

      const res = await patientPortalService.getDoctorSlots(DOCTOR_UUID, { days: 7 });
      expect(res.summaries[0]?.availableCount).toBe(0);
      expect(res.summaries[0]?.slots[0]?.isPast).toBe(true);
      expect(res.summaries[1]?.availableCount).toBe(1);
      expect(res.summaries[1]?.slots[1]?.isPast).toBe(false);
      expect(res.nextAvailableSlot).toBe(`${futureDate}T10:30:00`);
    });

    it('prevents booking a slot in the past', async () => {
      vi.mocked(doctorsService.getDoctorById).mockResolvedValue(activeDoc);
      mockQuery.mockResolvedValueOnce({ rows: [] }); // locations
      vi.mocked(appointmentsRepo.getSlotById).mockResolvedValue({
        id: SLOT_UUID,
        doctorId: DOCTOR_UUID,
        slotTime: '2020-01-01T09:00:00',
        session: 'morning',
        maxCapacity: 1,
        isBooked: false,
        start_time: '09:00:00',
        end_time: '09:30:00',
      });

      await expect(
        patientPortalService.bookAppointment(PATIENT_USER_UUID, {
          doctorId: DOCTOR_UUID,
          slotId: SLOT_UUID,
          purpose: 'Consultation',
        }),
      ).rejects.toThrow(ValidationError);
    });

    it('prevents booking an already booked slot', async () => {
      const futureDate = getFutureDateKey(2);
      vi.mocked(doctorsService.getDoctorById).mockResolvedValue(activeDoc);
      mockQuery.mockResolvedValueOnce({ rows: [] }); // locations
      vi.mocked(appointmentsRepo.getSlotById).mockResolvedValue({
        id: SLOT_UUID,
        doctorId: DOCTOR_UUID,
        slotTime: `${futureDate}T10:00:00`,
        session: 'morning',
        maxCapacity: 1,
        isBooked: true,
        start_time: '10:00:00',
        end_time: '10:30:00',
      });

      await expect(
        patientPortalService.bookAppointment(PATIENT_USER_UUID, {
          doctorId: DOCTOR_UUID,
          slotId: SLOT_UUID,
          purpose: 'Consultation',
        }),
      ).rejects.toThrow(ConflictError);
    });

    it('prevents booking on a blocked date/time range', async () => {
      const futureDate = getFutureDateKey(2);
      vi.mocked(doctorsService.getDoctorById).mockResolvedValue(activeDoc);
      mockQuery
        .mockResolvedValueOnce({ rows: [] }) // locations
        .mockResolvedValueOnce({ rows: [{ reason: 'Medical Conference' }] }); // blocked check

      vi.mocked(appointmentsRepo.getSlotById).mockResolvedValue({
        id: SLOT_UUID,
        doctorId: DOCTOR_UUID,
        slotTime: `${futureDate}T10:00:00`,
        session: 'morning',
        maxCapacity: 1,
        isBooked: false,
        start_time: '10:00:00',
        end_time: '10:30:00',
      });

      await expect(
        patientPortalService.bookAppointment(PATIENT_USER_UUID, {
          doctorId: DOCTOR_UUID,
          slotId: SLOT_UUID,
          purpose: 'Consultation',
        }),
      ).rejects.toThrow(/Medical Conference/i);
    });

    it('prevents duplicate patient booking at the same time', async () => {
      const futureDate = getFutureDateKey(2);
      vi.mocked(doctorsService.getDoctorById).mockResolvedValue(activeDoc);
      mockQuery
        .mockResolvedValueOnce({ rows: [] }) // locations
        .mockResolvedValueOnce({ rows: [] }) // blocked check
        .mockResolvedValueOnce({ rows: [{ id: 'pat-1', name: 'John Doe', phone: '9999999999', email: 'john@test.com', patient_code: 'PAT001', user_account_id: PATIENT_USER_UUID }] }) // patients lookup
        .mockResolvedValueOnce({ rows: [{ username: 'john@test.com' }] }) // user_accounts lookup
        .mockResolvedValueOnce({ rows: [{ id: 'existing-appt-1' }] }); // time conflict

      vi.mocked(appointmentsRepo.getSlotById).mockResolvedValue({
        id: SLOT_UUID,
        doctorId: DOCTOR_UUID,
        slotTime: `${futureDate}T10:00:00`,
        session: 'morning',
        maxCapacity: 1,
        isBooked: false,
        start_time: '10:00:00',
        end_time: '10:30:00',
      });

      await expect(
        patientPortalService.bookAppointment(PATIENT_USER_UUID, {
          doctorId: DOCTOR_UUID,
          slotId: SLOT_UUID,
          purpose: 'Consultation',
        }),
      ).rejects.toThrow(/already have an active appointment scheduled at this exact time/i);
    });

    it('prevents duplicate booking with the same doctor on the same date', async () => {
      const futureDate = getFutureDateKey(2);
      vi.mocked(doctorsService.getDoctorById).mockResolvedValue(activeDoc);
      mockQuery
        .mockResolvedValueOnce({ rows: [] }) // locations
        .mockResolvedValueOnce({ rows: [] }) // blocked check
        .mockResolvedValueOnce({ rows: [{ id: 'pat-1', name: 'John Doe', phone: '9999999999', email: 'john@test.com', patient_code: 'PAT001', user_account_id: PATIENT_USER_UUID }] }) // patients lookup
        .mockResolvedValueOnce({ rows: [{ username: 'john@test.com' }] }) // user_accounts lookup
        .mockResolvedValueOnce({ rows: [] }) // time conflict ok
        .mockResolvedValueOnce({ rows: [{ id: 'existing-doc-day-appt' }] }); // same doctor same day

      vi.mocked(appointmentsRepo.getSlotById).mockResolvedValue({
        id: SLOT_UUID,
        doctorId: DOCTOR_UUID,
        slotTime: `${futureDate}T10:00:00`,
        session: 'morning',
        maxCapacity: 1,
        isBooked: false,
        start_time: '10:00:00',
        end_time: '10:30:00',
      });

      await expect(
        patientPortalService.bookAppointment(PATIENT_USER_UUID, {
          doctorId: DOCTOR_UUID,
          slotId: SLOT_UUID,
          purpose: 'Consultation',
        }),
      ).rejects.toThrow(/already have an active appointment with Dr\. Narendran/i);
    });

    it('books an appointment successfully when all validations pass', async () => {
      const futureDate = getFutureDateKey(2);
      vi.mocked(doctorsService.getDoctorById).mockResolvedValue(activeDoc);
      mockQuery
        .mockResolvedValueOnce({ rows: [] }) // locations
        .mockResolvedValueOnce({ rows: [] }) // blocked check
        .mockResolvedValueOnce({ rows: [{ id: 'pat-1', name: 'John Doe', phone: '9999999999', email: 'john@test.com', patient_code: 'PAT001', user_account_id: PATIENT_USER_UUID }] }) // patients lookup
        .mockResolvedValueOnce({ rows: [{ username: 'john@test.com' }] }) // user_accounts lookup
        .mockResolvedValueOnce({ rows: [] }) // time conflict ok
        .mockResolvedValueOnce({ rows: [] }); // same doctor day ok

      vi.mocked(appointmentsRepo.getSlotById).mockResolvedValue({
        id: SLOT_UUID,
        doctorId: DOCTOR_UUID,
        slotTime: `${futureDate}T10:00:00`,
        session: 'morning',
        maxCapacity: 1,
        isBooked: false,
        start_time: '10:00:00',
        end_time: '10:30:00',
      });

      const createdAppt = {
        id: 'appt-999',
        patientId: PATIENT_USER_UUID,
        doctorId: DOCTOR_UUID,
        slotId: SLOT_UUID,
        scheduledStart: `${futureDate}T04:30:00.000Z`,
        scheduledEnd: `${futureDate}T04:55:00.000Z`,
        tokenNumber: '#01',
        purpose: 'General Consultation',
        status: 'scheduled' as const,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      vi.mocked(appointmentsService.createAppointment).mockResolvedValue(createdAppt);

      const res = await patientPortalService.bookAppointment(PATIENT_USER_UUID, {
        doctorId: DOCTOR_UUID,
        slotId: SLOT_UUID,
        purpose: 'General Consultation',
        patientNote: 'First visit',
      });

      expect(res.id).toBe('appt-999');
      expect(appointmentsService.createAppointment).toHaveBeenCalledWith(
        PATIENT_USER_UUID,
        expect.objectContaining({
          doctorId: DOCTOR_UUID,
          slotId: SLOT_UUID,
          purpose: 'General Consultation',
          patientNote: 'First visit',
          patientName: 'John Doe (PAT001)',
          patientPhone: '9999999999',
        }),
        'patient',
      );
    });
  });

  describe('Controller access guard', () => {
    it('rejects non-patient roles from calling patient portal controller directly', async () => {
      const req = {
        user: { id: 'admin-1', email: 'admin@test.com', role: 'admin', rbacRole: 'ADMIN' },
        query: {},
      } as unknown as Request;
      const res = {} as Response;

      await expect(patientPortalController.listDoctors(req, res)).rejects.toThrow(ForbiddenError);
    });
  });

  describe('Patient Prescriptions access & isolation', () => {
    it('lists prescriptions matching linked or unlinked email/phone patient IDs', async () => {
      mockQuery
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'pat-1',
              name: 'John Doe',
              phone: '9999999999',
              email: 'john@test.com',
              patient_code: 'PAT001',
              user_account_id: PATIENT_USER_UUID,
            },
          ],
        }) // getPatientProfile -> patients
        .mockResolvedValueOnce({ rows: [{ username: 'john@test.com' }] }) // getPatientProfile -> user_accounts
        .mockResolvedValueOnce({
          rows: [{ id: 'pat-legacy-2', user_account_id: null }],
        }); // resolveAllPatientIdentityIds -> email/phone fallback

      const rxList = [
        {
          id: 'rx-1',
          prescription_number: 'RX-0001',
          patient_id: 'pat-legacy-2',
          prescription_date: '2026-12-01',
          status: 'active' as const,
          doctor: {
            id: DOCTOR_UUID,
            name: 'Dr. Narendran',
            specialization: 'Oncology',
            specialty: 'Oncology',
          },
          medicines_count: 1,
          medicines: [],
          created_at: new Date().toISOString(),
        },
      ];
      vi.mocked(prescriptionsService.getPrescriptions).mockResolvedValue(rxList);

      const result = await patientPortalService.getMyPrescriptions(PATIENT_USER_UUID);
      expect(result).toHaveLength(1);
      expect(result[0]?.prescription_number).toBe('RX-0001');
      expect(prescriptionsService.getPrescriptions).toHaveBeenCalledWith(
        expect.objectContaining({
          patient_ids: expect.arrayContaining([PATIENT_USER_UUID, 'pat-1', 'pat-legacy-2']),
        }),
      );
    });

    it('denies access when a patient tries to view another patient prescription', async () => {
      vi.mocked(prescriptionsService.getPrescriptionById).mockResolvedValue({
        id: 'rx-other',
        patient_id: 'other-patient-id',
        prescription_date: '2026-12-01',
        status: 'active',
        doctor: {
          id: DOCTOR_UUID,
          name: 'Dr. Narendran',
          specialization: 'Oncology',
          specialty: 'Oncology',
        },
        medicines_count: 0,
        medicines: [],
        created_at: new Date().toISOString(),
      });
      mockQuery
        .mockResolvedValueOnce({ rows: [{ id: 'pat-1', name: 'John Doe', phone: '9999999999', email: 'john@test.com', patient_code: 'PAT001', user_account_id: PATIENT_USER_UUID }] })
        .mockResolvedValueOnce({ rows: [{ username: 'john@test.com' }] })
        .mockResolvedValueOnce({ rows: [] });
      vi.mocked(prescriptionsService.canAccessPrescription).mockResolvedValue(false);

      await expect(
        patientPortalService.getMyPrescriptionById(PATIENT_USER_UUID, 'rx-other'),
      ).rejects.toThrow(ForbiddenError);
    });
  });

  describe('Patient appointment rescheduling', () => {
    const rescheduleDoc = {
      id: DOCTOR_UUID,
      user_account_id: DOCTOR_UUID,
      name: 'Dr. Narendran',
      specialty: 'Medical Oncology',
      clinic: 'Adyar Clinic',
      rating: '5.0',
      reviews: '12',
      experience: '15+ years exp.',
      degrees: 'MBBS, DM',
      languages: 'English, Tamil',
      fee: '800',
      initials: 'DR',
      bio: 'Bio',
      hospitals: [],
      status: 'ACTIVE' as const,
      is_active: true,
    };

    it('rejects rescheduling an appointment belonging to another patient', async () => {
      mockQuery
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'appt-foreign',
              patient_id: 'other-patient-uuid',
              doctor_id: DOCTOR_UUID,
              slot_id: 'old-slot',
              status: 'scheduled',
            },
          ],
        }) // appointment lookup
        .mockResolvedValueOnce({ rows: [{ id: 'pat-1', name: 'John Doe', phone: '9999999999', email: 'john@test.com', patient_code: 'PAT001', user_account_id: PATIENT_USER_UUID }] })
        .mockResolvedValueOnce({ rows: [{ username: 'john@test.com' }] })
        .mockResolvedValueOnce({ rows: [] });

      await expect(
        patientPortalService.rescheduleAppointment('appt-foreign', PATIENT_USER_UUID, {
          newSlotId: SLOT_UUID,
        }),
      ).rejects.toThrow(ForbiddenError);
    });

    it('rejects rescheduling completed or cancelled appointments', async () => {
      mockQuery
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'appt-done',
              patient_id: PATIENT_USER_UUID,
              doctor_id: DOCTOR_UUID,
              slot_id: 'old-slot',
              status: 'completed',
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ username: 'john@test.com' }] })
        .mockResolvedValueOnce({ rows: [] });

      await expect(
        patientPortalService.rescheduleAppointment('appt-done', PATIENT_USER_UUID, {
          newSlotId: SLOT_UUID,
        }),
      ).rejects.toThrow(ValidationError);
    });

    it('reschedules an upcoming appointment to an available non-blocked slot', async () => {
      const futureDate = getFutureDateKey(3);
      vi.mocked(doctorsService.getDoctorById).mockResolvedValue(rescheduleDoc);
      vi.mocked(appointmentsRepo.getSlotById).mockResolvedValue({
        id: SLOT_UUID,
        doctorId: DOCTOR_UUID,
        slotTime: `${futureDate}T11:00:00`,
        session: 'morning',
        maxCapacity: 1,
        isBooked: false,
        start_time: '11:00:00',
        end_time: '11:30:00',
      });

      mockQuery
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'appt-1',
              patient_id: PATIENT_USER_UUID,
              doctor_id: DOCTOR_UUID,
              slot_id: 'old-slot-id',
              status: 'scheduled',
            },
          ],
        }) // appointment lookup
        .mockResolvedValueOnce({ rows: [] }) // getPatientProfile -> patients
        .mockResolvedValueOnce({ rows: [{ username: 'john@test.com' }] }) // getPatientProfile -> user_accounts
        .mockResolvedValueOnce({ rows: [] }) // resolveAllPatientIdentityIds extra patients
        .mockResolvedValueOnce({ rows: [] }) // locations
        .mockResolvedValueOnce({ rows: [] }) // blocked check
        .mockResolvedValueOnce({ rows: [] }) // getPatientProfile -> patients (validateSlot)
        .mockResolvedValueOnce({ rows: [{ username: 'john@test.com' }] }) // getPatientProfile -> user_accounts (validateSlot)
        .mockResolvedValueOnce({ rows: [] }) // time conflict ok
        .mockResolvedValueOnce({ rows: [] }); // same doctor day ok

      vi.mocked(appointmentsService.rescheduleAppointment).mockResolvedValue({
        id: 'appt-1',
        patientId: PATIENT_USER_UUID,
        doctorId: DOCTOR_UUID,
        slotId: SLOT_UUID,
        scheduledStart: `${futureDate}T05:30:00.000Z`,
        scheduledEnd: `${futureDate}T05:55:00.000Z`,
        tokenNumber: '#02',
        purpose: 'Consultation',
        status: 'rescheduled',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const updated = await patientPortalService.rescheduleAppointment(
        'appt-1',
        PATIENT_USER_UUID,
        { newSlotId: SLOT_UUID, reason: 'Work schedule change' },
      );

      expect(updated.status).toBe('rescheduled');
      expect(updated.slotId).toBe(SLOT_UUID);
      expect(appointmentsService.rescheduleAppointment).toHaveBeenCalledWith(
        'appt-1',
        PATIENT_USER_UUID,
        { newSlotId: SLOT_UUID, reason: 'Work schedule change' },
        'patient',
      );
    });
  });
});
