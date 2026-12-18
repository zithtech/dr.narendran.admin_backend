import type {MigrationBuilder} from 'node-pg-migrate';

/**
 * Tenant copy of migrations/1805200000000_repair_unique_user_account_links.ts.
 * Tenant databases are created from this folder alone (see createTenant in
 * src/modules/master/master.service.ts), so the repair must live here too. New
 * tenants get unique constraints from 1000000000000_create-tenant-tables and this
 * finds nothing to do. Existing tenants are migrated by `npm run migrate:tenants`
 * (scripts/migrate-tenants.ts), and get the index only if theirs is missing.
 * Self-contained on purpose: provisioning loads this folder at runtime. Keep the
 * SQL identical to the main copy (tests/unit/uniqueLinkRepairMigration.test.ts).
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

export function up(pgm: MigrationBuilder): void {
  pgm.sql(REPAIR_SQL);
}

/**
 * Drops only the indexes this migration created (see CREATED_INDEX_MARKER); an
 * index that was there before, even one with the same name, stays.
 */
export function down(pgm: MigrationBuilder): void {
  pgm.sql(REPAIR_DOWN_SQL);
}
