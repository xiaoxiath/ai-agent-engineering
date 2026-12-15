#!/bin/sh
set -eu

# Idempotent schema + migration + least-privilege role bootstrapper.
# Runs on every `docker compose up` via `postgres-migrate` so both fresh databases and
# in-place upgraded volumes converge cleanly to:
# - `agent_checkpoints.status` CHECK allowing ('running','waiting_human_approval','completed','rejected','failed')
# - Non-superuser runtime role `agent_app` with:
#     * append-only `SELECT, INSERT` on `agent_events` (NO UPDATE/DELETE)
#     * `SELECT, INSERT, UPDATE` on `agent_checkpoints` and `idempotent_effects` (NO DELETE)

SCHEMA_FILE="${SCHEMA_FILE:-/migrations/01-schema.sql}"
if [ -f "$SCHEMA_FILE" ]; then
  psql -v ON_ERROR_STOP=1 -f "$SCHEMA_FILE"
fi

psql -v ON_ERROR_STOP=1 -v app_password="$AGENT_APP_PASSWORD" <<'SQL'
-- Upgrade existing volumes whose CHECK constraint predates `'rejected'`.
ALTER TABLE agent_checkpoints
  DROP CONSTRAINT IF EXISTS agent_checkpoints_status_check;
ALTER TABLE agent_checkpoints
  ADD CONSTRAINT agent_checkpoints_status_check
  CHECK (status IN ('running', 'waiting_human_approval', 'completed', 'rejected', 'failed'));

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_app') THEN
    CREATE ROLE agent_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  ELSE
    ALTER ROLE agent_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$$;
ALTER ROLE agent_app WITH PASSWORD :'app_password';

REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON TABLE agent_events, agent_checkpoints, idempotent_effects FROM PUBLIC, agent_app;

GRANT USAGE ON SCHEMA public TO agent_app;
-- Append-only event log: agent_app MUST NOT overwrite or delete recorded history.
GRANT SELECT, INSERT ON TABLE agent_events TO agent_app;
-- Mutable state tables (checkpoints guarded by lease_epoch CAS; idempotent_effects transitions pending -> succeeded/failed_terminal): no DELETE.
GRANT SELECT, INSERT, UPDATE ON TABLE agent_checkpoints, idempotent_effects TO agent_app;
SQL
