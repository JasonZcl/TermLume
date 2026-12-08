-- First-time initialization only; passwords arrive via stdin from prepare_production.py.
-- Existing roles/databases are never adopted, altered, or removed by this script.
SET statement_timeout = '60s';
SELECT pg_advisory_lock(732861043);
DO $termlume$
BEGIN
 IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) THEN
  RAISE EXCEPTION 'Use a PostgreSQL administrator for first-time initialization';
 END IF;
 IF EXISTS(SELECT FROM pg_roles WHERE rolname IN ('termlume_owner','termlume_app'))
 OR EXISTS(SELECT FROM pg_database WHERE datname='termlume') THEN
  RAISE EXCEPTION 'TermLume database or role already exists; no objects were changed';
 END IF;
END $termlume$;

SET password_encryption = 'scram-sha-256';
BEGIN;
CREATE ROLE termlume_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
 NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD :'owner_password';
CREATE ROLE termlume_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
 NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD :'app_password';
COMMIT;

-- CREATE DATABASE runs outside a transaction. On interruption, inspect partial objects.
CREATE DATABASE termlume OWNER termlume_owner TEMPLATE template0 ENCODING 'UTF8';
REVOKE ALL ON DATABASE termlume FROM PUBLIC;
GRANT CONNECT ON DATABASE termlume TO termlume_app;
\connect termlume
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE,CREATE ON SCHEMA public TO termlume_owner;
