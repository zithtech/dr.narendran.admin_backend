import { pool } from '@/db/pool.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@/http/errors.js';
import { formatAppointmentDateTime } from '@/modules/appointments/appointments.formatter.js';
import * as appointmentsRepo from '@/modules/appointments/appointments.repository.js';
import * as appointmentsService from '@/modules/appointments/appointments.service.js';
import type { Appointment, AppointmentSlot, DateSlotSummary } from '@/modules/appointments/appointments.types.js';
import { isActiveDoctorStatus } from '@/modules/doctors/doctorStatus.js';
import { doctorsService, type FormattedDoctorInfo } from '@/modules/doctors/doctors.service.js';
import { medicalRecordsService } from '@/modules/medical_records/medicalRecords.service.js';
import type { MedicalRecord, PrescribedPendingTest } from '@/modules/medical_records/medicalRecords.types.js';
import {
  type FormattedPrescription,
  prescriptionsService,
} from '@/modules/prescriptions/prescriptions.service.js';

import type {
  BookPatientAppointmentInput,
  ReschedulePatientAppointmentInput,
} from './patient_portal.schema.js';

export interface PatientProfileSummary {
  userId: string;
  linkedPatientId: string | null;
  patientIds: string[];
  username: string;
  name: string;
  phone: string | null;
  email: string | null;
  patientCode: string | null;
}

export interface PatientDoctorLocation {
  id: string;
  location_name: string;
  address: string | null;
  map_link: string | null;
  is_primary: boolean;
}

export interface PatientAppointmentSlot extends AppointmentSlot {
  isPast: boolean;
}

export interface PatientDateSlotSummary extends Omit<DateSlotSummary, 'slots'> {
  slots: PatientAppointmentSlot[];
}

export interface PatientAppointmentListItem extends Appointment {
  date: string;
  time: string;
  doctorName: string;
  doctorSpecialty?: string | undefined;
  clinicName?: string | undefined;
  branchName?: string | undefined;
  prescriptionId?: string | undefined;
  prescriptionNumber?: string | undefined;
  /** The patient's review of this visit, when there is one. */
  review?: PatientAppointmentReview | undefined;
}

export interface PatientAppointmentReview {
  id: string;
  rating: number;
  status: string;
  /** Still active and within the 30 days a review may be edited. */
  canEdit: boolean;
}

/** Same window as the reviews module (REVIEW_EDIT_WINDOW_MS). */
const REVIEW_EDIT_DAYS = 30;

function getTodayIstDateKey(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function isDoctorActive(doc: FormattedDoctorInfo | null | undefined): doc is FormattedDoctorInfo {
  return Boolean(doc) && isActiveDoctorStatus(doc?.status);
}

export const patientPortalService = {
  async getPatientProfile(userId: string): Promise<PatientProfileSummary> {
    const patientIds = new Set<string>([userId]);
    let linkedPatientId: string | null = null;
    let username = '';
    let name = 'Patient';
    let phone: string | null = null;
    let email: string | null = null;
    let patientCode: string | null = null;

    // 1. Lookup patient profile record by user_account_id or id
    const patRes = await pool.query<{
      id: string;
      name: string | null;
      phone: string | null;
      email: string | null;
      patient_id: string | null;
      patient_code: string | null;
      user_account_id: string | null;
    }>(
      `SELECT id, name, phone, email, patient_id, patient_code, user_account_id
       FROM patients
       WHERE user_account_id = $1 OR id = $1
       LIMIT 1`,
      [userId],
    );

    if (patRes.rows[0]) {
      const p = patRes.rows[0];
      linkedPatientId = p.id;
      patientIds.add(p.id);
      if (p.user_account_id) patientIds.add(p.user_account_id);
      if (p.name) name = p.name;
      if (p.phone) phone = p.phone;
      if (p.email) email = p.email;
      patientCode = p.patient_code || p.patient_id || null;
    }

    // 2. Lookup login credentials in user_accounts
    const accRes = await pool.query<{ username: string }>(
      `SELECT username FROM user_accounts WHERE id = $1 LIMIT 1`,
      [userId],
    );
    if (accRes.rows[0]?.username) {
      username = accRes.rows[0].username;
      if (name === 'Patient') {
        name = username;
      }
      if (!email && username.includes('@')) {
        email = username;
      }
    }

    // 3. Fallback lookup in users (mobile app user table)
    if (!username || name === 'Patient') {
      try {
        const userRes = await pool.query<{
          name: string | null;
          email: string | null;
          phone: string | null;
        }>(
          `SELECT name, email, phone FROM users WHERE id = $1 LIMIT 1`,
          [userId],
        );
        if (userRes.rows[0]) {
          const u = userRes.rows[0];
          username = username || u.email || u.phone || '';
          if (name === 'Patient' && u.name) name = u.name;
          if (!phone && u.phone) phone = u.phone;
          if (!email && u.email) email = u.email;
        }
      } catch {
        // ignore if users table schema differs
      }
    }

    return {
      userId,
      linkedPatientId,
      patientIds: Array.from(patientIds),
      username: username || email || phone || 'Patient',
      name,
      phone,
      email,
      patientCode,
    };
  },

  async getActiveDoctors(filters?: {
    speciality?: string | undefined;
    search?: string | undefined;
    clinic?: string | undefined;
  }): Promise<FormattedDoctorInfo[]> {
    const doctors = await doctorsService.getAllDoctors({
      status: 'ACTIVE',
      ...(filters?.speciality ? { speciality: filters.speciality } : {}),
      ...(filters?.search ? { search: filters.search } : {}),
      ...(filters?.clinic ? { clinic: filters.clinic } : {}),
    });

    // Strictly enforce active status and exclude deactivated doctors
    return doctors.filter(isDoctorActive);
  },

  async getDoctorLocations(doctor: FormattedDoctorInfo): Promise<PatientDoctorLocation[]> {
    const candidateIds = [doctor.id, doctor.user_account_id].filter(Boolean) as string[];
    if (candidateIds.length === 0) return [];

    const { rows } = await pool.query<PatientDoctorLocation>(
      `SELECT id, location_name, address, map_link, COALESCE(is_primary, false) AS is_primary
       FROM doctor_locations
       WHERE doctor_id = ANY($1::uuid[])
       ORDER BY is_primary DESC, location_name ASC`,
      [candidateIds],
    );
    return rows;
  },

  async getActiveDoctorById(doctorId: string): Promise<{
    doctor: FormattedDoctorInfo;
    locations: PatientDoctorLocation[];
  }> {
    const raw = await doctorsService.getDoctorById(doctorId);
    if (!isDoctorActive(raw)) {
      throw new NotFoundError('Active doctor');
    }

    const locations = await this.getDoctorLocations(raw);
    return { doctor: raw, locations };
  },

  async getDoctorSlots(
    doctorId: string,
    params: {
      startDate?: string | undefined;
      days?: number | undefined;
      locationId?: string | undefined;
    },
  ): Promise<{
    doctor: FormattedDoctorInfo;
    locations: PatientDoctorLocation[];
    summaries: PatientDateSlotSummary[];
    nextAvailableSlot?: string | undefined;
  }> {
    const { doctor, locations } = await this.getActiveDoctorById(doctorId);

    const todayKey = getTodayIstDateKey();
    const startStr = params.startDate && params.startDate >= todayKey ? params.startDate : todayKey;
    const days = params.days ?? 7;
    const locationFilter = params.locationId && params.locationId.trim() ? params.locationId.trim() : 'all';

    const result = await appointmentsService.getSlots(startStr, days, doctor.id, locationFilter);
    const nowMs = Date.now();

    let nextAvailableSlot: string | undefined;
    const summaries: PatientDateSlotSummary[] = result.summaries.map((day) => {
      const processedSlots: PatientAppointmentSlot[] = day.slots.map((slot) => {
        const slotStartMs = new Date(`${slot.slotTime}+05:30`).getTime();
        const isPast = Number.isNaN(slotStartMs) || slotStartMs <= nowMs;
        const unavailable = slot.isBooked || isPast;

        if (!unavailable && !nextAvailableSlot) {
          nextAvailableSlot = slot.slotTime;
        }

        return {
          ...slot,
          isPast,
        };
      });

      const availableCount = processedSlots.filter((s) => !s.isBooked && !s.isPast).length;
      return {
        ...day,
        availableCount,
        isDoctorAvailable: availableCount > 0 && Boolean(day.isDoctorAvailable !== false) && !day.blockedReason,
        slots: processedSlots,
      };
    });

    return {
      doctor,
      locations,
      summaries,
      nextAvailableSlot,
    };
  },

  async validateSlotForPatient(params: {
    doctorId: string;
    slotId: string;
    patientUserId: string;
    excludeAppointmentId?: string | undefined;
    patientIdsOverride?: string[] | undefined;
  }): Promise<{
    doctor: FormattedDoctorInfo;
    slot: AppointmentSlot;
    profile: PatientProfileSummary;
  }> {
    // 1. Verify selected doctor exists and is ACTIVE
    const { doctor } = await this.getActiveDoctorById(params.doctorId);

    // 2. Resolve slot and ensure it belongs to the chosen active doctor
    const slot = await appointmentsRepo.getSlotById(params.slotId, doctor.id);
    if (!slot) {
      throw new NotFoundError('Selected appointment slot');
    }

    const doctorCandidateIds = [doctor.id, doctor.user_account_id].filter(Boolean) as string[];
    if (slot.doctorId && !doctorCandidateIds.includes(slot.doctorId)) {
      throw new ValidationError('Selected slot does not belong to the chosen doctor.');
    }

    // 3. Enforce non-past time restriction (IST)
    const slotStartMs = new Date(`${slot.slotTime}+05:30`).getTime();
    if (Number.isNaN(slotStartMs) || slotStartMs <= Date.now()) {
      throw new ValidationError(
        params.excludeAppointmentId
          ? 'Cannot reschedule an appointment to the past. Please choose an upcoming time slot.'
          : 'Cannot book an appointment in the past. Please choose an upcoming time slot.',
      );
    }

    // 4. Reject if slot is already booked or reserved
    if (slot.isBooked) {
      throw new ConflictError('Selected slot is no longer available. Please choose another time slot.');
    }

    // 5. Enforce blocked dates/times in exact IST date & time
    const [slotDateStr = '', rawTimePart = '00:00:00'] = slot.slotTime.split('T');
    const startTimeStr = (slot.start_time || rawTimePart).slice(0, 8);
    const endTimeStr = (slot.end_time || rawTimePart).slice(0, 8);

    const blockedCheck = await pool.query<{ reason: string | null }>(
      `SELECT reason
       FROM doctor_blocked_dates
       WHERE doctor_id = ANY($1::uuid[])
         AND blocked_date = $2::date
         AND start_time < $4::time
         AND end_time > $3::time
       LIMIT 1`,
      [doctorCandidateIds, slotDateStr, startTimeStr, endTimeStr],
    );

    if (blockedCheck.rows.length > 0) {
      const reason = blockedCheck.rows[0]?.reason?.trim();
      throw new ConflictError(
        reason
          ? `Doctor is unavailable during this time (${reason}).`
          : 'Doctor has blocked this date and time. Please select another slot.',
      );
    }

    // 6. Prevent duplicate patient bookings (exact same time OR same doctor on same date)
    const profile = await this.getPatientProfile(params.patientUserId);
    const patientIds =
      params.patientIdsOverride && params.patientIdsOverride.length > 0
        ? params.patientIdsOverride
        : profile.patientIds;
    const slotIso = new Date(`${slot.slotTime}+05:30`).toISOString();

    const timeConflictRes = await pool.query<{ id: string }>(
      params.excludeAppointmentId
        ? `SELECT id
           FROM appointments
           WHERE patient_id = ANY($1::uuid[])
             AND id != $3::uuid
             AND status IN ('scheduled', 'confirmed', 'rescheduled')
             AND scheduled_start = $2::timestamptz
           LIMIT 1`
        : `SELECT id
           FROM appointments
           WHERE patient_id = ANY($1::uuid[])
             AND status IN ('scheduled', 'confirmed', 'rescheduled')
             AND scheduled_start = $2::timestamptz
           LIMIT 1`,
      params.excludeAppointmentId ? [patientIds, slotIso, params.excludeAppointmentId] : [patientIds, slotIso],
    );

    if (timeConflictRes.rows.length > 0) {
      throw new ConflictError(
        'You already have an active appointment scheduled at this exact time.',
      );
    }

    const sameDoctorDayRes = await pool.query<{ id: string }>(
      params.excludeAppointmentId
        ? `SELECT id
           FROM appointments
           WHERE patient_id = ANY($1::uuid[])
             AND doctor_id = ANY($2::uuid[])
             AND id != $4::uuid
             AND status IN ('scheduled', 'confirmed', 'rescheduled')
             AND DATE(scheduled_start AT TIME ZONE 'Asia/Kolkata') = $3::date
           LIMIT 1`
        : `SELECT id
           FROM appointments
           WHERE patient_id = ANY($1::uuid[])
             AND doctor_id = ANY($2::uuid[])
             AND status IN ('scheduled', 'confirmed', 'rescheduled')
             AND DATE(scheduled_start AT TIME ZONE 'Asia/Kolkata') = $3::date
           LIMIT 1`,
      params.excludeAppointmentId
        ? [patientIds, doctorCandidateIds, slotDateStr, params.excludeAppointmentId]
        : [patientIds, doctorCandidateIds, slotDateStr],
    );

    if (sameDoctorDayRes.rows.length > 0) {
      throw new ConflictError(
        `You already have an active appointment with ${doctor.name} on ${slotDateStr}.`,
      );
    }

    return { doctor, slot, profile };
  },

  async bookAppointment(
    patientUserId: string,
    input: BookPatientAppointmentInput,
  ): Promise<Appointment> {
    const { doctor, slot, profile } = await this.validateSlotForPatient({
      doctorId: input.doctorId,
      slotId: input.slotId,
      patientUserId,
    });

    // 7. Reuse existing appointment creation pipeline (atomic FOR UPDATE lock + notifications)
    const displayName = profile.patientCode
      ? `${profile.name} (${profile.patientCode})`
      : profile.name;

    return appointmentsService.createAppointment(
      patientUserId,
      {
        doctorId: doctor.id,
        slotId: slot.id,
        purpose: input.purpose,
        patientNote: input.patientNote ?? undefined,
        patientName: displayName,
        patientPhone: profile.phone ?? undefined,
      },
      'patient',
    );
  },

  async getMyAppointments(
    patientUserId: string,
    tab: 'upcoming' | 'history',
  ): Promise<PatientAppointmentListItem[]> {
    const patientIds = await this.resolveAllPatientIdentityIds(patientUserId);
    const isUpcoming = tab === 'upcoming';

    const { rows } = await pool.query<any>(
      `SELECT
         a.id,
         a.patient_id AS "patientId",
         a.doctor_id AS "doctorId",
         a.slot_id AS "slotId",
         a.scheduled_start AS "scheduledStart",
         a.scheduled_end AS "scheduledEnd",
         a.token_number AS "tokenNumber",
         a.purpose,
         a.patient_note AS "patientNote",
         a.patient_name AS "patientName",
         a.patient_phone AS "patientPhone",
         a.status,
         a.reschedule_reason AS "rescheduleReason",
         a.cancellation_reason AS "cancellationReason",
         a.cancelled_by AS "cancelledBy",
         a.created_at AS "createdAt",
         a.updated_at AS "updatedAt",
         COALESCE(d.name, 'Doctor') AS "docFullName",
         d.qualification AS "docQualifications",
         d.specialization AS "docSpecialty",
         d.phone AS "docContactPhone",
         d.clinic_address AS "docClinicAddress",
         h.name AS "clinicName",
         hb.name AS "branchName",
         rx."prescriptionId",
         rx."prescriptionNumber",
         rv.id AS "reviewId",
         rv.rating AS "reviewRating",
         rv.status AS "reviewStatus",
         (rv.status = 'ACTIVE'
           AND rv.created_at > NOW() - INTERVAL '${REVIEW_EDIT_DAYS} days') AS "reviewCanEdit"
       FROM appointments a
       LEFT JOIN doctors d ON (a.doctor_id = d.user_account_id OR a.doctor_id = d.id)
       LEFT JOIN hospitals h ON d.hospital_id = h.id
       LEFT JOIN hospital_branches hb ON d.branch_id = hb.id
       LEFT JOIN LATERAL (
         SELECT pr.id AS "prescriptionId",
                pr.prescription_number AS "prescriptionNumber"
         FROM prescriptions pr
         WHERE pr.appointment_id = a.id
         ORDER BY pr.created_at DESC
         LIMIT 1
       ) rx ON true
       -- At most one review per appointment (unique index).
       LEFT JOIN doctor_reviews rv ON rv.appointment_id = a.id
       WHERE a.patient_id = ANY($1::uuid[])
         AND ${
           isUpcoming
             ? `a.status IN ('scheduled', 'confirmed', 'rescheduled') AND a.scheduled_start >= NOW() - INTERVAL '1 hour'`
             : `(a.status IN ('completed', 'cancelled', 'no_show') OR a.scheduled_start < NOW() - INTERVAL '1 hour')`
         }
       ORDER BY ${isUpcoming ? 'a.scheduled_start ASC' : 'a.scheduled_start DESC'}`,
      [patientIds],
    );

    return rows.map((r) => {
      const { dateStr, timeStr } = formatAppointmentDateTime(r.scheduledStart);
      const rawToken = r.tokenNumber ? String(r.tokenNumber).trim() : '01';
      const tokenDisplay = rawToken.startsWith('#') ? rawToken : `#${rawToken}`;
      const docName = r.docFullName.startsWith('Dr.') ? r.docFullName : `Dr. ${r.docFullName}`;

      return {
        id: r.id,
        patientId: r.patientId,
        doctorId: r.doctorId,
        slotId: r.slotId ?? undefined,
        scheduledStart: new Date(r.scheduledStart).toISOString(),
        scheduledEnd: new Date(r.scheduledEnd).toISOString(),
        date: dateStr,
        time: timeStr,
        tokenNumber: tokenDisplay,
        purpose: r.purpose,
        patientNote: r.patientNote ?? undefined,
        patientName: r.patientName ?? undefined,
        patientPhone: r.patientPhone ?? undefined,
        status: r.status,
        rescheduleReason: r.rescheduleReason ?? undefined,
        cancellationReason: r.cancellationReason ?? undefined,
        cancelledBy: r.cancelledBy ?? undefined,
        createdAt: new Date(r.createdAt).toISOString(),
        updatedAt: new Date(r.updatedAt).toISOString(),
        doctorName: docName,
        doctorSpecialty: r.docSpecialty ?? undefined,
        clinicName: r.clinicName ?? undefined,
        branchName: r.branchName ?? undefined,
        prescriptionId: r.prescriptionId ?? undefined,
        prescriptionNumber: r.prescriptionNumber ?? undefined,
        review: r.reviewId
          ? {
              id: r.reviewId,
              rating: Number(r.reviewRating),
              status: r.reviewStatus,
              canEdit: r.reviewCanEdit === true,
            }
          : undefined,
        doctor: {
          userId: r.doctorId,
          fullName: docName,
          qualifications: r.docQualifications ?? undefined,
          specialty: r.docSpecialty ?? undefined,
          clinicName: r.clinicName ?? undefined,
          clinicAddress: r.docClinicAddress ?? undefined,
          contactPhone: r.docContactPhone ?? undefined,
        },
      };
    });
  },

  async rescheduleAppointment(
    appointmentId: string,
    patientUserId: string,
    input: ReschedulePatientAppointmentInput,
  ): Promise<Appointment> {
    const apptRes = await pool.query<{
      id: string;
      patient_id: string | null;
      doctor_id: string;
      slot_id: string | null;
      status: string;
    }>(
      `SELECT id, patient_id, doctor_id, slot_id, status
       FROM appointments
       WHERE id = $1
       LIMIT 1`,
      [appointmentId],
    );

    const appt = apptRes.rows[0];
    if (!appt) {
      throw new NotFoundError('Appointment');
    }

    const patientIds = await this.resolveAllPatientIdentityIds(patientUserId);
    if (!appt.patient_id || !patientIds.includes(String(appt.patient_id))) {
      throw new ForbiddenError('You do not have permission to reschedule this appointment.');
    }

    if (!['scheduled', 'confirmed', 'rescheduled'].includes((appt.status || '').toLowerCase())) {
      throw new ValidationError('Only upcoming scheduled appointments can be rescheduled.');
    }

    if (appt.slot_id && input.newSlotId === appt.slot_id) {
      throw new ValidationError('Please select a different time slot to reschedule.');
    }

    await this.validateSlotForPatient({
      doctorId: appt.doctor_id,
      slotId: input.newSlotId,
      patientUserId,
      excludeAppointmentId: appointmentId,
      patientIdsOverride: patientIds,
    });

    const txActorId =
      appt.patient_id === patientUserId ? patientUserId : String(appt.patient_id);

    return appointmentsService.rescheduleAppointment(
      appointmentId,
      txActorId,
      {
        newSlotId: input.newSlotId,
        reason: input.reason ?? undefined,
      },
      'patient',
    );
  },

  async cancelAppointment(
    appointmentId: string,
    patientUserId: string,
    reason?: string,
  ): Promise<Appointment> {
    return appointmentsService.cancelAppointment(appointmentId, patientUserId, reason, 'patient');
  },

  async resolveAllPatientIdentityIds(userId: string): Promise<string[]> {
    const profile = await this.getPatientProfile(userId);
    const ids = new Set<string>(profile.patientIds);

    const identifiers = [profile.email, profile.phone, profile.username]
      .map((val) => (typeof val === 'string' ? val.trim() : ''))
      .filter((val) => val.length > 0 && val !== 'Patient');

    const normalizedPhones = Array.from(
      new Set(
        identifiers
          .map((val) => val.replace(/\D/g, ''))
          .filter((digits) => digits.length >= 10),
      ),
    );
    const normalizedEmails = Array.from(
      new Set(identifiers.filter((val) => val.includes('@')).map((val) => val.toLowerCase())),
    );

    try {
      const { rows } = await pool.query<{
        id: string;
        user_account_id: string | null;
      }>(
        `SELECT id, user_account_id
         FROM patients
         WHERE user_account_id = $1
            OR id = $1
            OR (
              user_account_id IS NULL
              AND (
                ($2::text[] <> '{}' AND LOWER(COALESCE(email, '')) = ANY($2::text[]))
                OR ($3::text[] <> '{}' AND REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g') = ANY($3::text[]))
              )
            )`,
        [userId, normalizedEmails, normalizedPhones],
      );
      for (const row of rows) {
        if (row.id) ids.add(String(row.id));
        if (row.user_account_id) ids.add(String(row.user_account_id));
      }
    } catch {
      // Fallback safely to profile.patientIds
    }

    return Array.from(ids);
  },

  async getMyPrescriptions(
    patientUserId: string,
    filters?: { status?: string | undefined; search?: string | undefined },
  ): Promise<FormattedPrescription[]> {
    const patientIds = await this.resolveAllPatientIdentityIds(patientUserId);
    if (patientIds.length === 0) return [];

    return prescriptionsService.getPrescriptions({
      patient_ids: patientIds,
      ...(filters?.status ? { status: filters.status } : {}),
      ...(filters?.search ? { search: filters.search } : {}),
      limit: 200,
      offset: 0,
    });
  },

  async getMyPrescriptionById(
    patientUserId: string,
    prescriptionId: string,
  ): Promise<FormattedPrescription> {
    const prescription = await prescriptionsService.getPrescriptionById(prescriptionId);
    if (!prescription) {
      throw new NotFoundError('Prescription not found.');
    }

    const patientIds = await this.resolveAllPatientIdentityIds(patientUserId);
    const ownsDirect = Boolean(prescription.patient_id && patientIds.includes(String(prescription.patient_id)));
    const ownsViaAccess = await prescriptionsService.canAccessPrescription(
      patientUserId,
      'patient',
      prescription,
    );

    if (!ownsDirect && !ownsViaAccess) {
      throw new ForbiddenError('You do not have permission to view this prescription.');
    }

    return prescription;
  },

  async getMyMedicalRecords(patientUserId: string): Promise<{
    records: MedicalRecord[];
    pendingPrescribedTests: PrescribedPendingTest[];
  }> {
    const patientIds = await this.resolveAllPatientIdentityIds(patientUserId);
    if (patientIds.length === 0) {
      return { records: [], pendingPrescribedTests: [] };
    }

    const recordMap = new Map<string, MedicalRecord>();
    const pendingMap = new Map<string, PrescribedPendingTest>();

    for (const pid of patientIds) {
      try {
        const dossier = await medicalRecordsService.getPatientDossier(pid);
        for (const rec of dossier.records) {
          recordMap.set(rec.id, {
            ...rec,
            documentUrl: `/api/patient-portal/medical-records/${rec.id}/file`,
          });
        }
        for (const pending of dossier.pendingPrescribedTests) {
          pendingMap.set(pending.id, pending);
        }
      } catch (err) {
        if (err instanceof NotFoundError) {
          continue;
        }
        throw err;
      }
    }

    return {
      records: Array.from(recordMap.values()).sort(
        (a, b) => new Date(b.reportDate || b.createdAt).getTime() - new Date(a.reportDate || a.createdAt).getTime(),
      ),
      pendingPrescribedTests: Array.from(pendingMap.values()),
    };
  },

  async getMyMedicalRecordFile(patientUserId: string, recordId: string) {
    const patientIds = await this.resolveAllPatientIdentityIds(patientUserId);
    const record = await medicalRecordsService.getRecordById(recordId);
    if (!patientIds.includes(String(record.patientId))) {
      throw new NotFoundError('Medical record not found.');
    }
    return medicalRecordsService.getRecordStream(recordId);
  },
};

