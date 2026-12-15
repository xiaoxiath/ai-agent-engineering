-- Production Reference Schema for Ch08:
-- Event Sourcing + Atomic Checkpoints + Idempotent Side Effects + Lease Epoch Fencing.

CREATE TABLE IF NOT EXISTS agent_events (
  session_id   TEXT        NOT NULL,
  seq          BIGINT      NOT NULL,
  event_type   TEXT        NOT NULL,
  payload      JSONB       NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (session_id, seq)
);

CREATE TABLE IF NOT EXISTS agent_checkpoints (
  session_id        TEXT        PRIMARY KEY,
  -- Mirrors `SessionCheckpoint["status"]` in `src/runtime/durable-runner.ts` (`running` /
  -- `waiting_human_approval` / `completed` / `rejected`) plus terminal `failed`.
  status            TEXT        NOT NULL CHECK (status IN ('running', 'waiting_human_approval', 'completed', 'rejected', 'failed')),
  lease_owner       TEXT,
  lease_epoch       BIGINT      NOT NULL DEFAULT 0,
  lease_expires_at  TIMESTAMPTZ,
  messages          JSONB       NOT NULL,
  pending_tool_call JSONB,
  pending_reason    TEXT,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Monotonic Lease Fencing: a worker MUST pass its claimed `lease_epoch` in the WHERE clause
-- on every checkpoint/terminal update so an expired zombie worker can never overwrite a newer owner.
CREATE INDEX IF NOT EXISTS idx_agent_checkpoints_lease
  ON agent_checkpoints (status, lease_expires_at)
  WHERE status = 'running';

-- Cross-session business idempotency: keyed by (tenant_id, idempotency_key), NOT session_id,
-- so retrying the same business operation in a different session cannot execute twice.
-- `status` distinguishes write-ahead 'pending' (unknown outcome -> reconcile downstream),
-- 'succeeded' (safe replay), and 'failed_terminal' (permanent business rejection).
CREATE TABLE IF NOT EXISTS idempotent_effects (
  tenant_id       TEXT        NOT NULL DEFAULT 'default',
  idempotency_key TEXT        NOT NULL,
  session_id      TEXT        NOT NULL,
  status          TEXT        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed_terminal')),
  request_hash    TEXT        NOT NULL,
  result_payload  JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_idempotent_effects_session
  ON idempotent_effects (session_id);
