import { describe, expect, it, vi } from 'vitest';

import { down as downAttendance } from '../../migrations/1803700000001_create_attendance_tables.js';
import { down as downChat } from '../../migrations/1803700000002_create_chat_tables.js';
import { down as downBlockedDates } from '../../migrations/1803700000003_upgrade_doctor_blocked_dates.js';
import { down as downDoctorProfile } from '../../migrations/1803700000004_add_profile_columns_to_doctors.js';
import { down as downShiftMgmt } from '../../migrations/1803700000005_add_shift_management_to_attendance.js';
import { down as downAllianceSeeds } from '../../migrations/1803700000020_seed_alliance_categories_and_specializations.js';
import { down as downVisitFk } from '../../migrations/1803700000021_drop_previous_visit_document_fk.js';
import { down as downPatientVitals } from '../../migrations/1803700000022_adopt_patient_code_and_vitals_columns.js';
import { down as downPortalConfigs } from '../../migrations/1803700000023_create_portal_module_configs.js';
import { down as downAppSettings } from '../../migrations/1803700000024_create_app_settings_and_profile_branding.js';
import { down as downResetTokens } from '../../migrations/1803700000040_create_password_reset_tokens.js';

describe('Adoption migrations non-destructive rollback (P1 #42)', () => {
  const adoptionMigrations = [
    ['1803700000001_create_attendance_tables', downAttendance],
    ['1803700000002_create_chat_tables', downChat],
    ['1803700000003_upgrade_doctor_blocked_dates', downBlockedDates],
    ['1803700000004_add_profile_columns_to_doctors', downDoctorProfile],
    ['1803700000005_add_shift_management_to_attendance', downShiftMgmt],
    ['1803700000020_seed_alliance_categories_and_specializations', downAllianceSeeds],
    ['1803700000021_drop_previous_visit_document_fk', downVisitFk],
    ['1803700000022_adopt_patient_code_and_vitals_columns', downPatientVitals],
    ['1803700000023_create_portal_module_configs', downPortalConfigs],
    ['1803700000024_create_app_settings_and_profile_branding', downAppSettings],
    ['1803700000040_create_password_reset_tokens', downResetTokens],
  ] as const;

  it.each(adoptionMigrations)(
    '%s down() executes without dropping adopted tables, columns, or legacy data',
    async (_name, downFn) => {
      const sql = vi.fn();
      const dropTable = vi.fn();
      const dropColumns = vi.fn();
      const pgm = {
        sql,
        dropTable,
        dropColumns,
      } as any;

      await expect(downFn(pgm)).resolves.toBeUndefined();

      expect(dropTable).not.toHaveBeenCalled();
      expect(dropColumns).not.toHaveBeenCalled();

      const emittedSql = sql.mock.calls.map((args) => String(args[0] ?? '')).join('\n');
      expect(emittedSql).not.toMatch(/\bDROP\s+(TABLE|COLUMN)\b/i);
      expect(emittedSql).not.toMatch(/\bDELETE\s+FROM\b/i);
    },
  );
});

