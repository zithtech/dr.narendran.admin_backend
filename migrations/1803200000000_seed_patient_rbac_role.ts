import type { MigrationBuilder } from 'node-pg-migrate';

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE rbac_role_permissions
      ADD COLUMN IF NOT EXISTS can_create boolean DEFAULT false,
      ADD COLUMN IF NOT EXISTS can_update boolean DEFAULT false,
      ADD COLUMN IF NOT EXISTS can_manage boolean DEFAULT false;

    INSERT INTO rbac_modules (slug, name, description) VALUES
      ('DOCTORS', 'Doctors', 'Manage doctor profiles, specializations, qualifications, and credentials'),
      ('AVAILABILITY', 'Availability & Slots', 'Configure doctor weekly consultation hours and appointment slot duration'),
      ('LOCATIONS', 'Location Management', 'Configure and manage doctor practice locations, consultation rooms, and clinic coordinates'),
      ('APPOINTMENTS', 'Appointments', 'Schedule, track, manage, reschedule, and cancel patient consultations'),
      ('PRESCRIPTIONS', 'Prescriptions', 'Create, view, and print doctor e-prescriptions and clinical records'),
      ('PATIENT_SUPPORT', 'Patient Support', 'Handle patient support inquiries, live chat, and customer service tickets'),
      ('SUPPORT', 'General Support', 'System-wide support ticketing and inquiry help desk'),
      ('CHAT', 'Chat', 'Direct messaging and real-time communication with doctors, patients, and staff'),
      ('REVIEWS', 'Ratings & Reviews', 'Monitor patient doctor reviews, star ratings, and consultation feedback')
    ON CONFLICT (slug) DO NOTHING;

    INSERT INTO rbac_roles (name, description, is_system_role)
    VALUES (
      'PATIENT',
      'Patient portal access for browsing active doctors, viewing availability & slots, and booking appointments.',
      false
    )
    ON CONFLICT (name) DO NOTHING;

    INSERT INTO rbac_role_permissions (
      role_name, module_slug, can_read, can_write, can_delete, can_create, can_update, can_manage
    )
    VALUES
      ('PATIENT', 'DOCTORS', true, false, false, false, false, false),
      ('PATIENT', 'AVAILABILITY', true, false, false, false, false, false),
      ('PATIENT', 'LOCATIONS', true, false, false, false, false, false),
      ('PATIENT', 'APPOINTMENTS', true, true, false, true, true, false),
      ('PATIENT', 'PRESCRIPTIONS', true, false, false, false, false, false),
      ('PATIENT', 'PATIENT_SUPPORT', true, true, false, true, true, false),
      ('PATIENT', 'SUPPORT', true, true, false, true, true, false),
      ('PATIENT', 'CHAT', true, true, false, true, true, false),
      ('PATIENT', 'REVIEWS', true, true, false, true, false, false)
    ON CONFLICT (role_name, module_slug) DO NOTHING;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DELETE FROM rbac_role_permissions WHERE role_name = 'PATIENT';
    DELETE FROM rbac_roles WHERE name = 'PATIENT';
  `);
}

