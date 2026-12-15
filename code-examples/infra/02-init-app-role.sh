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

-- Upgrade existing `idempotent_effects` volumes from legacy PK (session_id, idempotency_key)
-- to cross-session PK (tenant_id, idempotency_key) + pending/succeeded/failed_terminal lifecycle.
ALTER TABLE idempotent_effects
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE idempotent_effects
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'succeeded';
ALTER TABLE idempotent_effects
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE idempotent_effects
  ALTER COLUMN status SET DEFAULT 'pending';
ALTER TABLE idempotent_effects
  ALTER COLUMN result_payload DROP NOT NULL;
ALTER TABLE idempotent_effects
  DROP CONSTRAINT IF EXISTS idempotent_effects_status_check;
ALTER TABLE idempotent_effects
  ADD CONSTRAINT idempotent_effects_status_check
  CHECK (status IN ('pending', 'succeeded', 'failed_terminal'));

DO $$
DECLARE
  pk_name TEXT;
  pk_cols TEXT;
BEGIN
  SELECT con.conname,
         string_agg(att.attname, ',' ORDER BY u.ord)
    INTO pk_name, pk_cols
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord) ON TRUE
    JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = u.attnum
   WHERE nsp.nspname = current_schema()
     AND rel.relname = 'idempotent_effects'
     AND con.contype = 'p'
   GROUP BY con.conname;

  IF pk_cols IS DISTINCT FROM 'tenant_id,idempotency_key' THEN
    IF pk_name IS NOT NULL THEN
      EXECUTE format('ALTER TABLE idempotent_effects DROP CONSTRAINT %I', pk_name);
    END IF;
    ALTER TABLE idempotent_effects
      ADD CONSTRAINT idempotent_effects_pkey PRIMARY KEY (tenant_id, idempotency_key);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_idempotent_effects_session
  ON idempotent_effects (session_id);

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
