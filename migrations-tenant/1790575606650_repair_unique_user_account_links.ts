import type {MigrationBuilder} from 'node-pg-migrate';

/**
 * Tenant copy of migrations/1805200000000_repair_unique_user_account_links.ts.
 * Tenant databases are created from this folder alone (see createTenant in
 * src/modules/master/master.service.ts), so the repair must live here too. New
 * tenants get unique constraints from 1000000000000_create-tenant-tables and this
 * finds nothing to do; existing tenants get the index only if theirs is missing.
 * Self-contained on purpose: provisioning loads this folder at runtime. Keep the
 * SQL identical to the main copy (tests/unit/uniqueLinkRepairMigration.test.ts).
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

export function up(pgm: MigrationBuilder): void {
  pgm.sql(REPAIR_SQL);
}

/** Drops only the indexes this migration created; every older index stays. */
export function down(pgm: MigrationBuilder): void {
  pgm.sql(REPAIR_DOWN_SQL);
}
