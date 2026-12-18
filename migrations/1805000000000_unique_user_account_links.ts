import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * One user account can be linked to at most one doctor and one patient record.
 * The services check this, but two requests at the same moment can both pass the
 * check; only a unique index stops the second. Databases created from the tenant
 * schema already have one (`doctors_user_account_id_key`,
 * `patients_user_account_id_key`); this adds it only where no unique index on the
 * column exists, so it never duplicates the existing one.
 *
 * If a database already has an account linked twice, creating the index fails
 * and the migration stops: those links must be corrected by hand first.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DO $$
    DECLARE
      t text;
    BEGIN
      FOREACH t IN ARRAY ARRAY['doctors', 'patients'] LOOP
        IF NOT EXISTS (
          SELECT 1
            FROM pg_index i
            JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
           WHERE i.indrelid = to_regclass(t)
             AND i.indisunique
             AND i.indnatts = 1
             AND a.attname = 'user_account_id'
        ) THEN
          EXECUTE format(
            'CREATE UNIQUE INDEX %I ON %I (user_account_id) WHERE user_account_id IS NOT NULL',
            'uq_' || t || '_user_account_id', t
          );
        END IF;
      END LOOP;
    END $$;
  `);
}

/** Drops only the indexes this migration created; the original constraints stay. */
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP INDEX IF EXISTS uq_doctors_user_account_id;
    DROP INDEX IF EXISTS uq_patients_user_account_id;
  `);
}
