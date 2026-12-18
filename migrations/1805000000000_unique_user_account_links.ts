import type {MigrationBuilder} from 'node-pg-migrate';

/**
 * One user account can be linked to at most one doctor and one patient record.
 * The services check this, but two requests at the same moment can both pass the
 * check; only a unique index stops the second. Databases created from the tenant
 * schema already have one (`doctors_user_account_id_key`,
 * `patients_user_account_id_key`); this adds one only where no existing index
 * enforces the rule for every linked row.
 *
 * An existing index counts only if it is unique, valid and live (not left behind
 * by a failed build), checked immediately (not deferred to commit), has
 * user_account_id as its only key with no expression, and is either not partial
 * or limited to exactly `user_account_id IS NOT NULL` (all linked rows). A
 * partial index with any other condition (say, active rows only) leaves rows
 * uncovered, so the full index is added next to it.
 *
 * If a database already has an account linked twice, creating the index fails
 * and the migration stops: those links must be corrected by hand first.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DO $$
    DECLARE
      t text;
      idx text;
    BEGIN
      FOREACH t IN ARRAY ARRAY['doctors', 'patients'] LOOP
        idx := 'uq_' || t || '_user_account_id';

        -- This migration's own index, left invalid by an interrupted build: rebuild it.
        IF EXISTS (
          SELECT 1 FROM pg_index i
           WHERE i.indexrelid = to_regclass(idx)
             AND NOT (i.indisvalid AND i.indisready AND i.indislive)
        ) THEN
          EXECUTE format('DROP INDEX %I', idx);
        END IF;

        IF NOT EXISTS (
          SELECT 1
            FROM pg_index i
            JOIN pg_attribute a
              ON a.attrelid = i.indrelid
             AND a.attnum = i.indkey[0]
             AND NOT a.attisdropped
           WHERE i.indrelid = to_regclass(t)
             AND a.attname = 'user_account_id'
             AND i.indisunique
             AND i.indisvalid
             AND i.indisready
             AND i.indislive
             AND i.indimmediate
             AND i.indnkeyatts = 1
             AND i.indexprs IS NULL
             AND (i.indpred IS NULL
                  OR pg_get_expr(i.indpred, i.indrelid) = '(user_account_id IS NOT NULL)')
        ) THEN
          EXECUTE format(
            'CREATE UNIQUE INDEX %I ON %I (user_account_id) WHERE user_account_id IS NOT NULL',
            idx, t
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
