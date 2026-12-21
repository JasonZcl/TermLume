-- Run once as the PostgreSQL administrator against the migrated TermLume database.
-- Deliberately fail on an existing role. Set its password interactively with \password.
\set ON_ERROR_STOP on
BEGIN;
DO $$
BEGIN
  IF current_database() <> 'termlume' OR to_regclass('termlume.workspaces') IS NULL
     OR to_regclass('public.termlume_migrations') IS NULL THEN
    RAISE EXCEPTION 'Connect to the migrated termlume database first';
  END IF;
END $$;

-- The application tables use row-level security. A backup must see every workspace.
CREATE ROLE termlume_backup LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOINHERIT NOREPLICATION BYPASSRLS;
GRANT CONNECT ON DATABASE termlume TO termlume_backup;
GRANT USAGE ON SCHEMA public, termlume TO termlume_backup;
GRANT SELECT ON public.termlume_migrations TO termlume_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA termlume TO termlume_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA termlume TO termlume_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE termlume_owner IN SCHEMA termlume
  GRANT SELECT ON TABLES TO termlume_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE termlume_owner IN SCHEMA termlume
  GRANT SELECT ON SEQUENCES TO termlume_backup;
ALTER ROLE termlume_backup SET default_transaction_read_only = on;
COMMIT;
