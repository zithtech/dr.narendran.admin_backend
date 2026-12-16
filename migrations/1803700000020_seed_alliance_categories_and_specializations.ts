import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Adopts the default alliance categories and specializations that
 * ensureAllianceCategoriesTable / ensureAllianceSpecializationsTable used to
 * seed at runtime (the tables themselves come from 1802900000000).
 *
 * As before, each list is seeded only when its table is empty, so a hospital
 * that has already curated its own list is left alone.
 */
const CATEGORIES = [
  'Cardiology',
  'Neurology',
  'Orthopedics',
  'Pediatrics',
  'Oncology',
  'Dermatology',
  'General Medicine',
  'General Surgery',
  'Obstetrics & Gynecology',
  'ENT / Otorhinolaryngology',
  'Ophthalmology',
  'Nephrology',
  'Psychiatry',
  'Gastroenterology',
  'Pulmonology',
  'Consultant Specialist',
];

const SPECIALIZATIONS = [
  'Interventional Cardiology',
  'Pediatric Cardiology',
  'Spine Surgery',
  'Joint Replacement & Arthroscopy',
  'Surgical Oncology',
  'Medical Oncology',
  'Radiation Oncology',
  'Clinical Hematology',
  'Neuro Surgery',
  'Neonatology',
  'Critical Care Medicine',
  'Diabetology & Endocrinology',
  'Urology & Andrology',
  'Plastic & Reconstructive Surgery',
  'Bariatric Surgery',
  'Rheumatology',
  'Gastrointestinal Surgery',
  'Vascular Surgery',
];

const literalList = (names: string[]): string =>
  names.map((name) => `('${name.replace(/'/g, "''")}')`).join(',\n      ');

const seedIfEmpty = (table: string, names: string[]): string => `
    INSERT INTO ${table} (name, status)
    SELECT v.name, 'ACTIVE'
    FROM (VALUES
      ${literalList(names)}
    ) AS v(name)
    WHERE NOT EXISTS (SELECT 1 FROM ${table})
    ON CONFLICT (name) DO NOTHING;
`;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(seedIfEmpty('alliance_doctor_categories', CATEGORIES));
  pgm.sql(seedIfEmpty('alliance_doctor_specializations', SPECIALIZATIONS));
}

/**
 * Seed rows may have been edited or linked to doctors since, and the same rows
 * were also created by the old runtime code, so they are not deleted.
 */
export async function down(_pgm: MigrationBuilder): Promise<void> {
  // Intentionally empty: see comment above.
}
