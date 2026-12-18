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
 * Existing tenant databases get it from `npm run migrate:tenants`
 * (scripts/migrate-tenants.ts), which also checks the index is there afterwards.
 */

/**
 * Comment put on each index this migration creates. Rollback drops an index only
 * when it carries this comment, so an index of the same name that was there
 * before (made by hand, or by anything else) is never dropped.
 */
export const CREATED_INDEX_MARKER =
  'created by migration repair_unique_user_account_links; its rollback drops it';

/**
 * A unique index on `to_regclass(t)` that already stops an account being linked
 * twice. `t` is the table name: a plpgsql variable in REPAIR_SQL, a column in
 * MISSING_LINK_INDEX_SQL.
 */
const QUALIFYING_INDEX = `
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
                OR pg_get_expr(i.indpred, i.indrelid) = '(user_account_id IS NOT NULL)')`;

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

      IF NOT EXISTS (${QUALIFYING_INDEX}
      ) THEN
        EXECUTE format(
          'CREATE UNIQUE INDEX %I ON %I (user_account_id) WHERE user_account_id IS NOT NULL',
          idx, t
        );
        EXECUTE format('COMMENT ON INDEX %I IS %L', idx, '${CREATED_INDEX_MARKER}');
      END IF;
    END LOOP;
  END $$;
`;

/** Drops an index only if REPAIR_SQL created it (it carries the marker comment). */
export const REPAIR_DOWN_SQL = `
  DO $$
  DECLARE
    idx text;
  BEGIN
    FOREACH idx IN ARRAY ARRAY['uq_doctors_user_account_link', 'uq_patients_user_account_link'] LOOP
      IF obj_description(to_regclass(idx), 'pg_class') = '${CREATED_INDEX_MARKER}' THEN
        EXECUTE format('DROP INDEX %I', idx);
      END IF;
    END LOOP;
  END $$;
`;

/**
 * Lists each of doctors and patients that exists but still has no qualifying
 * unique index on user_account_id. Empty once the repair has run.
 * scripts/migrate-tenants.ts uses it to verify every tenant after migrating it.
 */
export const MISSING_LINK_INDEX_SQL = `
  SELECT t AS table_name
    FROM unnest(ARRAY['doctors', 'patients']) AS tables(t)
   WHERE to_regclass(t) IS NOT NULL
     AND NOT EXISTS (${QUALIFYING_INDEX}
     )
   ORDER BY t
`;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(REPAIR_SQL);
}

/**
 * Drops only the indexes this migration created (see CREATED_INDEX_MARKER); an
 * index that was there before, even one with the same name, stays.
 */
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(REPAIR_DOWN_SQL);
}
