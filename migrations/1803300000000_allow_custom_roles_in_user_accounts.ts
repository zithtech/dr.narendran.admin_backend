import type { MigrationBuilder } from 'node-pg-migrate';

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DO $$
    DECLARE
      c RECORD;
      col_type text;
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'user_accounts'
      ) THEN
        FOR c IN
          SELECT conname
          FROM pg_constraint
          WHERE conrelid = 'public.user_accounts'::regclass
            AND contype = 'c'
            AND pg_get_constraintdef(oid) ILIKE '%role%'
        LOOP
          EXECUTE format('ALTER TABLE public.user_accounts DROP CONSTRAINT IF EXISTS %I', c.conname);
        END LOOP;

        SELECT data_type INTO col_type
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'user_accounts'
          AND column_name = 'role';

        IF col_type = 'USER-DEFINED' THEN
          ALTER TABLE public.user_accounts ALTER COLUMN role TYPE varchar(50) USING role::text;
        END IF;
      END IF;
    END
    $$;
  `);
}

export async function down(_pgm: MigrationBuilder): Promise<void> {
  // Keep flexible varchar(50) role column to avoid breaking custom RBAC role assignments.
}

