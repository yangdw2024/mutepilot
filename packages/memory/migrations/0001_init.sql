-- PostgreSQL 16+ with pgvector schema for Enterprise Group Chat AI Agent
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- L3: Long-term structured facts, decisions, todos & blockers (versioned state machine)
CREATE TABLE IF NOT EXISTS memory_items (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       TEXT NOT NULL,
  scope_type      TEXT NOT NULL CHECK (scope_type IN ('PRIVATE', 'GROUP', 'PROJECT_SHARED', 'ORG_PUBLIC')),
  scope_id        TEXT NOT NULL,
  item_type       TEXT NOT NULL CHECK (item_type IN ('decision', 'todo', 'fact', 'blocker')),
  title           TEXT NOT NULL,
  content         TEXT NOT NULL,
  embedding       VECTOR(1536),
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'completed', 'revoked')),
  superseded_by   UUID REFERENCES memory_items(id),
  owner_user_id   TEXT,
  due_at          TIMESTAMPTZ,
  source_group_id TEXT NOT NULL,
  source_msg_ids  TEXT[] NOT NULL,
  confidence      REAL NOT NULL,
  needs_reassignment BOOLEAN NOT NULL DEFAULT FALSE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_memory_scope_active
  ON memory_items (tenant_id, scope_type, scope_id, status)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_memory_source_msgs
  ON memory_items USING GIN (source_msg_ids);

-- L2: Episodic topic summaries folded from L1 sliding window overflow
CREATE TABLE IF NOT EXISTS episodic_summaries (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       TEXT NOT NULL,
  group_id        TEXT NOT NULL,
  thread_id       TEXT,
  summary         TEXT NOT NULL,
  embedding       VECTOR(1536),
  start_msg_id    TEXT NOT NULL,
  end_msg_id      TEXT NOT NULL,
  started_at      TIMESTAMPTZ NOT NULL,
  ended_at        TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Server-side frozen HITL drafts (PendingAction)
CREATE TABLE IF NOT EXISTS pending_actions (
  action_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  short_code      TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  tenant_id       TEXT NOT NULL,
  group_id        TEXT NOT NULL,
  thread_id       TEXT,
  card_message_id TEXT,
  updatable_handle TEXT,
  initiator_user_id TEXT NOT NULL,
  risk_tier       TEXT NOT NULL CHECK (risk_tier IN ('T2', 'T3')),
  allowed_approvers TEXT[] NOT NULL,
  taint_warning   TEXT,
  tool_name       TEXT NOT NULL,
  frozen_args     JSONB NOT NULL,
  resource_precondition JSONB,
  status          TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
  decided_by      TEXT,
  decided_at      TIMESTAMPTZ,
  expires_at      TIMESTAMPTZ NOT NULL,
  execution_result_ref TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pending_actions_expiry
  ON pending_actions (status, expires_at)
  WHERE status = 'PENDING_APPROVAL';

-- Append-only hash-chained immutable audit log
CREATE TABLE IF NOT EXISTS audit_logs (
  audit_id        TEXT PRIMARY KEY,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  trace_id        TEXT NOT NULL,
  tenant_id       TEXT NOT NULL,
  group_id        TEXT,
  payload         JSONB NOT NULL,
  prev_log_hash   TEXT NOT NULL,
  entry_hash      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_tenant_time
  ON audit_logs (tenant_id, created_at DESC);
