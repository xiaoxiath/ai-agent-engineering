#!/bin/sh
set -eu

# Idempotent schema + migration + least-privilege role bootstrapper.
# Runs on every `docker compose up` via `postgres-migrate` so both fresh databases and
# in-place upgraded volumes converge cleanly to:
# - `agent_checkpoints.status` CHECK allowing ('running','waiting_human_approval','completed','rejected','failed')
# - `idempotent_effects` cross-session PK `(tenant_id, idempotency_key)` with safe legacy
#   duplicate handling:
#     * Identical legacy cross-session duplicates (same `request_hash` and `result_payload`)
#       are archived losslessly to `idempotent_effects_migration_archive` before promoting the
#       earliest canonical row.
#     * Divergent cross-session conflicts (different `request_hash` or `result_payload` sharing
#       a key) fail closed with an actionable DBA remediation message and never silently drop rows.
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
  divergent_count BIGINT;
  exact_dup_count BIGINT;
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
    -- 1. Pre-flight check: abort loudly if any legacy duplicate key carries DIVERGENT
    --    request_hash or semantic JSONB result_payload (never cast JSONB to text so semantically
    --    equal JSON numbers like `{"a":1}` and `{"a":1.0}` are treated identically).
    SELECT COUNT(*)
      INTO divergent_count
      FROM (
        SELECT tenant_id, idempotency_key
          FROM idempotent_effects
         GROUP BY tenant_id, idempotency_key
        HAVING COUNT(*) > 1
           AND (
             COUNT(DISTINCT request_hash) > 1
             OR COUNT(DISTINCT result_payload) > 1
             OR (
               COUNT(*) FILTER (WHERE result_payload IS NULL) > 0
               AND COUNT(*) FILTER (WHERE result_payload IS NOT NULL) > 0
             )
           )
      ) AS conflicts;

    IF divergent_count > 0 THEN
      RAISE EXCEPTION
        'Migration halted: % divergent duplicate (tenant_id, idempotency_key) group(s) found in idempotent_effects. Inspect conflicting rows only with: SELECT tenant_id, idempotency_key, session_id, request_hash, result_payload FROM idempotent_effects WHERE (tenant_id, idempotency_key) IN (SELECT tenant_id, idempotency_key FROM idempotent_effects GROUP BY 1, 2 HAVING COUNT(*) > 1 AND (COUNT(DISTINCT request_hash) > 1 OR COUNT(DISTINCT result_payload) > 1 OR (COUNT(*) FILTER (WHERE result_payload IS NULL) > 0 AND COUNT(*) FILTER (WHERE result_payload IS NOT NULL) > 0))); reconcile conflicting rows manually before re-running migration.',
        divergent_count;
    END IF;

    -- 2. Identical cross-session duplicates (same request_hash + result_payload): archive redundant
    --    rows losslessly before promoting the earliest canonical row so the PK upgrade converges.
    SELECT COUNT(*)
      INTO exact_dup_count
      FROM (
        SELECT tenant_id, idempotency_key
          FROM idempotent_effects
         GROUP BY tenant_id, idempotency_key
        HAVING COUNT(*) > 1
      ) AS exact_dups;

    IF exact_dup_count > 0 THEN
      CREATE TABLE IF NOT EXISTS idempotent_effects_migration_archive (
        archived_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        tenant_id       TEXT        NOT NULL,
        idempotency_key TEXT        NOT NULL,
        session_id      TEXT        NOT NULL,
        status          TEXT        NOT NULL,
        request_hash    TEXT        NOT NULL,
        result_payload  JSONB,
        created_at      TIMESTAMPTZ NOT NULL
      );

      WITH ranked AS (
        SELECT ctid,
               tenant_id,
               idempotency_key,
               session_id,
               status,
               request_hash,
               result_payload,
               created_at,
               ROW_NUMBER() OVER (
                 PARTITION BY tenant_id, idempotency_key
                 ORDER BY created_at ASC, session_id ASC
               ) AS rn
          FROM idempotent_effects
      ),
      archived AS (
        INSERT INTO idempotent_effects_migration_archive
          (tenant_id, idempotency_key, session_id, status, request_hash, result_payload, created_at)
        SELECT tenant_id, idempotency_key, session_id, status, request_hash, result_payload, created_at
          FROM ranked
         WHERE rn > 1
        RETURNING 1
      )
      DELETE FROM idempotent_effects
       WHERE ctid IN (SELECT ctid FROM ranked WHERE rn > 1);
    END IF;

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
