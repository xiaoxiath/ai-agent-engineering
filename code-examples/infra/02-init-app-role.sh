#!/bin/sh
set -eu

# Provision a non-superuser runtime role (`agent_app`) with least-privilege grants on the
# three runtime tables (never connect application workers as PostgreSQL superuser).
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_password="$AGENT_APP_PASSWORD" <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_app') THEN
    CREATE ROLE agent_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$$;
ALTER ROLE agent_app WITH PASSWORD :'app_password';

REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO agent_app;
GRANT SELECT, INSERT, UPDATE ON TABLE agent_events, agent_checkpoints, idempotent_effects TO agent_app;
SQL
