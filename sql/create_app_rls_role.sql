-- ---------------------------------------------------------------------------
-- Runtime database role for the API, so row-level security is enforced.
--
-- Why: Postgres superusers and roles with BYPASSRLS skip every RLS policy,
-- so while the API connects as `postgres` the tenant policies from migration
-- 1803100000000 do nothing. The API must connect as a role that is neither.
--
-- How to run (as a superuser, e.g. postgres), ONCE PER DATABASE - the main
-- database and every tenant database (hms_cauvery, hms_govt, ...):
--
--   psql "$DATABASE_URL" -v app_password="'<strong password>'" -f sql/create_app_rls_role.sql
--
-- Then point APP_DATABASE_URL at drnarendran_app, restart the API, check the
-- startup log no longer prints "SECURITY: ... row-level security ... NOT
-- enforced", and finally set DB_REQUIRE_RLS=true.
--
-- Tenant databases: the tenant pools reuse APP_DATABASE_URL's credentials with
-- the tenant's database name swapped in (src/db/tenant-pool.ts), so the grants
-- below must exist in every tenant database or those connections will fail.
-- ---------------------------------------------------------------------------

\set ON_ERROR_STOP on

-- 1. The role (cluster-wide; skipped if it already exists).
SELECT format('CREATE ROLE drnarendran_app LOGIN PASSWORD %s NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE', :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'drnarendran_app')
\gexec

-- Make sure an existing role cannot bypass RLS either.
ALTER ROLE drnarendran_app NOSUPERUSER NOBYPASSRLS;

-- 2. Access to this database and schema.
SELECT format('GRANT CONNECT, TEMPORARY ON DATABASE %I TO drnarendran_app', current_database())
\gexec
GRANT USAGE, CREATE ON SCHEMA public TO drnarendran_app;

-- 3. Data access on everything that exists now ...
GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON ALL TABLES IN SCHEMA public TO drnarendran_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO drnarendran_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO drnarendran_app;

-- ... and on everything migrations (run as the owner role) create later.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES TO drnarendran_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO drnarendran_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO drnarendran_app;

-- 4. Runtime DDL.
-- Several services run CREATE TABLE IF NOT EXISTS / ALTER TABLE ... ADD COLUMN
-- IF NOT EXISTS at startup or on first use. ALTER needs table OWNERSHIP, which
-- GRANTs cannot give. Two options - pick one:
--
--   a) Recommended long-term: move that DDL into migrations, leave ownership
--      with the migration role, and nothing else is needed here.
--
--   b) Quick: make drnarendran_app the owner of the existing tables. Tables
--      have FORCE ROW LEVEL SECURITY, so owning them does NOT let the role skip
--      the tenant policies. Uncomment to apply:
--
-- SELECT format('ALTER TABLE %I.%I OWNER TO drnarendran_app', schemaname, tablename)
--   FROM pg_tables WHERE schemaname = 'public'
-- \gexec
-- SELECT format('ALTER SEQUENCE %I.%I OWNER TO drnarendran_app', sequence_schema, sequence_name)
--   FROM information_schema.sequences WHERE sequence_schema = 'public'
-- \gexec

-- 5. Check: must return rolsuper = f and rolbypassrls = f.
SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'drnarendran_app';
