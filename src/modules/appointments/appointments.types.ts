export type AppointmentStatus =
  | 'scheduled'
  | 'confirmed'
  | 'rescheduled'
  | 'completed'
  | 'cancelled'
  | 'no_show';

export type AppointmentSession = 'morning' | 'afternoon' | 'evening';

export interface DoctorProfile {
  userId: string;
  fullName: string;
  qualifications?: string | undefined;
  specialty?: string | undefined;
  clinicName?: string | undefined;
  clinicAddress?: string | undefined;
  contactPhone?: string | undefined;
  contactEmail?: string | undefined;
  profileImageUrl?: string | undefined;
  status?: string | undefined;
}

export interface LocationInfo {
  id: string;
  name: string;
  address?: string | null | undefined;
  map_link?: string | null | undefined;
  is_primary?: boolean | undefined;
}

export interface AppointmentSlot {
  id: string;
  doctorId: string;
  slotTime: string;
  session: AppointmentSession;
  maxCapacity: number;
  isBooked: boolean;
  /** The slot has ended: shown for reference, never bookable. */
  isPast?: boolean | undefined;
  start_time?: string | undefined;
  end_time?: string | undefined;
  location_id?: string | undefined;
  locationId?: string | undefined;
  location_name?: string | undefined;
  location_address?: string | undefined;
  location?: LocationInfo | undefined;
  source?: 'custom' | 'regular' | undefined;
}

export interface DateSlotSummary {
  date: string; // YYYY-MM-DD
  dayName: string; // e.g. Mon, Tue
  dayNumber: number; // e.g. 18
  availableCount: number;
  isDoctorAvailable?: boolean | undefined;
  blockedReason?: string | undefined;
  locationId?: string | undefined;
  locationName?: string | undefined;
  locationAddress?: string | undefined;
  location?: LocationInfo | undefined;
  source?: 'custom' | 'regular' | 'combined' | undefined;
  slots: AppointmentSlot[];
}

export interface Appointment {
  id: string;
  patientId: string;
  doctorId: string;
  slotId?: string | undefined;
  scheduledStart: string;
  scheduledEnd: string;
  tokenNumber: string;
  purpose: string;
  doctor_id?: string | undefined;
  patientNote?: string | undefined;
  patientName?: string | undefined;
  patientPhone?: string | undefined;
  status: AppointmentStatus;
  rescheduleReason?: string | undefined;
  cancellationReason?: string | undefined;
  cancelledBy?: string | undefined;
  createdAt: string;
  updatedAt: string;
  doctor?: DoctorProfile | undefined;
}

export interface CreateAppointmentPayload {
  slotId?: string | null | undefined;
  purpose: string;
  patientNote?: string | null | undefined;
  patientName?: string | null | undefined;
  patientPhone?: string | null | undefined;
  patientId?: string | null | undefined;
  patient_id?: string | null | undefined;
  doctorId?: string | null | undefined;
  doctor_id?: string | null | undefined;
  appointmentDate?: string | null | undefined;
  appointmentTime?: string | null | undefined;
}

export type CreateAppointmentInput = CreateAppointmentPayload;

export interface RescheduleAppointmentInput {
  newSlotId: string;
  reason?: string | undefined;
}

export interface CancelAppointmentInput {
  reason?: string | undefined;
}

export interface AdminAppointmentFilter {
  status?: string | undefined;
  doctorId?: string | undefined;
  patientId?: string | undefined;
  date?: string | undefined;
  search?: string | undefined;
}

export interface AdminAppointmentItem {
  id: string;
  patientId: string;
  patientName: string;
  patientPhone: string;
  patientEmail?: string | undefined;
  patientGender?: string | undefined;
  patientDob?: string | undefined;
  doctorId: string;
  doctorName: string;
  doctorSpecialty?: string | undefined;
  doctorPhone?: string | undefined;
  doctorEmail?: string | undefined;
  branchName?: string | undefined;
  hospitalName?: string | undefined;
  slotId?: string | undefined;
  scheduledStart: string;
  scheduledEnd: string;
  date: string;
  time: string;
  tokenNumber: string;
  purpose: string;
  patientNote?: string | undefined;
  status: AppointmentStatus;
  rescheduleReason?: string | undefined;
  cancellationReason?: string | undefined;
  cancelledBy?: string | undefined;
  createdAt: string;
  updatedAt: string;
}

export interface DoctorScheduleAppointmentItem {
  id: string;
  patientId: string;
  patientName: string;
  patientPhone: string;
  patientEmail?: string | undefined;
  doctorId: string;
  scheduledStart: string;
  scheduledEnd: string;
  date: string;
  time: string;
  tokenNumber: string;
  purpose: string;
  patientNote?: string | undefined;
  status: AppointmentStatus;
  rescheduleReason?: string | undefined;
  cancellationReason?: string | undefined;
  /** Id of the patient record; `patientId` may be the patient's login account instead. */
  patientRecordId?: string | undefined;
  checkedInAt?: string | undefined;
  consultationStartedAt?: string | undefined;
  /** The staff's own note; patients never see it. */
  staffNote?: string | undefined;
  createdAt: string;
}

export interface DoctorScheduleSummary {
  id: string;
  userAccountId?: string | undefined;
  name: string;
  specialization: string;
  phone?: string | undefined;
  email?: string | undefined;
  hospitalName?: string | undefined;
  branchName?: string | undefined;
  profileImageUrl?: string | undefined;
  stats: {
    total: number;
    scheduled: number;
    completed: number;
    cancelled: number;
  };
  appointments: DoctorScheduleAppointmentItem[];
}

export interface DoctorDailyScheduleResult {
  date: string;
  totalAppointments: number;
  doctors: DoctorScheduleSummary[];
}

export interface DoctorAvailabilityItem {
  start_time: string;
  end_time: string;
  slot_length?: number | undefined;
  status?: string | undefined;
  is_available?: boolean | undefined;
  location_id?: string | undefined;
  locationId?: string | undefined;
  location_name?: string | undefined;
  location_address?: string | undefined;
  location?: LocationInfo | undefined;
  source?: 'custom' | 'regular' | undefined;
}

export interface DoctorAvailabilityResult {
  source: 'custom' | 'regular' | 'combined';
  availability: DoctorAvailabilityItem[];
}

export type RescheduleRequestStatus =
  | 'pending'
  | 'confirmed'
  | 'declined'
  | 'cancelled'
  | 'expired';

export interface AppointmentRescheduleRequest {
  id: string;
  appointmentId: string;
  doctorId: string;
  patientId: string;
  proposedSlotId: string;
  proposedStart: string;
  proposedEnd: string;
  reason?: string | undefined;
  status: RescheduleRequestStatus;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  lastReminderSentAt?: string | undefined;
  reminderCount?: number | undefined;
  appointment?: Appointment | undefined;
  doctor?: DoctorProfile | undefined;
}

export interface DoctorRescheduleRequestItem {
  id: string;
  appointmentId: string;
  doctorId: string;
  patientId: string;
  patientName: string;
  patientPhone: string;
  patientGender?: string | undefined;
  patientProfileImageUrl?: string | undefined;
  proposedSlotId: string;
  proposedStart: string;
  proposedEnd: string;
  origScheduledStart: string;
  origScheduledEnd: string;
  tokenNumber?: number | string | null | undefined;
  appointmentPurpose?: string | null | undefined;
  reason?: string | undefined;
  status: RescheduleRequestStatus;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  lastReminderSentAt?: string | undefined;
  reminderCount: number;
}

export interface CreateRescheduleRequestInput {
  newSlotId: string;
  reason?: string | undefined;
}

export interface ChooseAlternativeSlotInput {
  newSlotId: string;
  reason?: string | undefined;
}

export interface WithdrawRescheduleRequestInput {
  reason?: string | undefined;
}

