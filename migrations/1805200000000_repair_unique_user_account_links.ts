import type {MigrationBuilder} from 'node-pg-migrate';

/**
 * Forward repair of 1805000000000_unique_user_account_links. Its first release
 * accepted any unique index whose columns included user_account_id, so a database
 * that ran it may rely on an index that does not stop an account being linked to
 * two doctor or patient records (one left invalid by a failed build, a deferred
 * constraint, a composite or expression index, or one limited to some rows only).
 * Databases that already ran that release never run it again; this migration
 * re-checks every database and adds the missing index where needed.
 *
 * An existing index counts only if it is unique, valid and live, checked
 * immediately (not deferred to commit), has user_account_id as its only key with
 * no expression, and is either not partial or limited to exactly
 * `user_account_id IS NOT NULL`. Where none qualifies, `uq_<table>_user_account_link`
 * is created. Where one does, nothing changes.
 *
 * If an account is already linked twice, creating the index fails and the
 * migration stops: those links must be corrected by hand first.
 *
 * The same migration runs on tenant databases as
 * migrations-tenant/1790575606650_repair_unique_user_account_links.ts; keep the SQL
 * of both in step (tests/unit/uniqueLinkRepairMigration.test.ts checks it).
 */
export const REPAIR_SQL = `
  DO $$
  DECLARE
    t text;
    idx text;
  BEGIN
    FOREACH t IN ARRAY ARRAY['doctors', 'patients'] LOOP
      CONTINUE WHEN to_regclass(t) IS NULL;
      idx := 'uq_' || t || '_user_account_link';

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
`;

export const REPAIR_DOWN_SQL = `
  DROP INDEX IF EXISTS uq_doctors_user_account_link;
  DROP INDEX IF EXISTS uq_patients_user_account_link;
`;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(REPAIR_SQL);
}

/** Drops only the indexes this migration created; every older index stays. */
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(REPAIR_DOWN_SQL);
}
