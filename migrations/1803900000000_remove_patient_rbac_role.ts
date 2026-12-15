import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Removes the PATIENT role from Roles & Permissions. Patients keep their access:
 * it comes from the Patient portal's Default Modules and the built-in
 * PATIENT_DEFAULT_PERMISSIONS, which apply when no PATIENT role row exists.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DELETE FROM rbac_role_permissions WHERE UPPER(role_name) = 'PATIENT';
    DELETE FROM rbac_roles WHERE UPPER(name) = 'PATIENT';
  `);
}

/** Restores the role as first seeded; permission edits made since are not recoverable. */
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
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
