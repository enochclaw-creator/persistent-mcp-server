-- ============================================================
-- Persistent MCP Server — Database Schema
-- Run this in your Supabase SQL Editor to set up all tables,
-- functions, and indexes.
-- ============================================================

-- Enable required extensions
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ── Core Tables ────────────────────────────────────────────

-- Thoughts: the main memory store
CREATE TABLE IF NOT EXISTS thoughts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  content TEXT NOT NULL,
  embedding VECTOR(1536),
  project TEXT NOT NULL DEFAULT 'default',
  metadata JSONB DEFAULT '{}',
  importance INTEGER DEFAULT 5 CHECK (importance >= 1 AND importance <= 10),
  source_agent UUID REFERENCES agents(id),
  retrieval_count INTEGER DEFAULT 0,
  is_deleted BOOLEAN DEFAULT FALSE,
  deleted_at TIMESTAMPTZ,
  resolved BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Agents: authenticated clients with scoped permissions
CREATE TABLE IF NOT EXISTS agents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  key_hash TEXT NOT NULL UNIQUE,
  scopes TEXT[] NOT NULL DEFAULT '{"read-only"}',
  project_filter TEXT[],
  active BOOLEAN DEFAULT TRUE,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Audit log: every operation is tracked
CREATE TABLE IF NOT EXISTS agent_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id UUID REFERENCES agents(id),
  agent_name TEXT,
  tool_name TEXT NOT NULL,
  input_summary TEXT,
  success BOOLEAN DEFAULT TRUE,
  error_message TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Thought feedback: explicit and implicit retrieval quality signals
CREATE TABLE IF NOT EXISTS thought_feedback (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  thought_id UUID REFERENCES thoughts(id),
  query TEXT,
  similarity REAL,
  was_useful BOOLEAN,
  feedback_type TEXT DEFAULT 'implicit', -- 'implicit' or 'explicit'
  context TEXT,
  agent_id UUID REFERENCES agents(id),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Spark reports: cached intelligence analysis
CREATE TABLE IF NOT EXISTS spark_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mode TEXT NOT NULL,
  project TEXT,
  report JSONB,
  summary TEXT,
  delivered_to_telegram BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Workflow scores: scorecard history
CREATE TABLE IF NOT EXISTS workflow_scores (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  overall_score REAL,
  grade TEXT,
  capture_velocity REAL,
  retrieval_precision REAL,
  project_coverage REAL,
  action_completion REAL,
  spark_engagement REAL,
  memory_freshness REAL,
  agent_diversity REAL,
  raw_metrics JSONB,
  sentiment_summary TEXT,
  recommendations TEXT[],
  score_delta REAL DEFAULT 0,
  trend TEXT DEFAULT 'new',
  period_start TIMESTAMPTZ,
  period_end TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Build sessions: optional work session tracking
CREATE TABLE IF NOT EXISTS build_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project TEXT,
  description TEXT,
  started_at TIMESTAMPTZ DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- ── Indexes ────────────────────────────────────────────────

CREATE INDEX IF NOT EXISTS idx_thoughts_project ON thoughts(project) WHERE NOT is_deleted;
CREATE INDEX IF NOT EXISTS idx_thoughts_created ON thoughts(created_at DESC) WHERE NOT is_deleted;
CREATE INDEX IF NOT EXISTS idx_thoughts_importance ON thoughts(importance DESC) WHERE NOT is_deleted;
CREATE INDEX IF NOT EXISTS idx_thoughts_embedding ON thoughts USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);
CREATE INDEX IF NOT EXISTS idx_audit_agent ON agent_audit_log(agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedback_thought ON thought_feedback(thought_id, created_at DESC);

-- ── Functions ──────────────────────────────────────────────

-- Semantic search via pgvector
CREATE OR REPLACE FUNCTION match_thoughts(
  query_embedding VECTOR(1536),
  match_threshold FLOAT DEFAULT 0.65,
  match_count INT DEFAULT 10,
  filter_project TEXT DEFAULT NULL,
  filter_metadata JSONB DEFAULT '{}'
)
RETURNS TABLE (
  id UUID,
  content TEXT,
  project TEXT,
  metadata JSONB,
  importance INTEGER,
  created_at TIMESTAMPTZ,
  similarity FLOAT
)
LANGUAGE plpgsql
AS $$
BEGIN
  RETURN QUERY
  SELECT
    t.id,
    t.content,
    t.project,
    t.metadata,
    t.importance,
    t.created_at,
    1 - (t.embedding <=> query_embedding) AS similarity
  FROM thoughts t
  WHERE NOT t.is_deleted
    AND (filter_project IS NULL OR t.project = filter_project)
    AND 1 - (t.embedding <=> query_embedding) > match_threshold
  ORDER BY t.embedding <=> query_embedding
  LIMIT match_count;
END;
$$;

-- Increment retrieval count
CREATE OR REPLACE FUNCTION increment_retrieval(tid UUID)
RETURNS VOID
LANGUAGE sql
AS $$
  UPDATE thoughts SET retrieval_count = retrieval_count + 1 WHERE id = tid;
$$;

-- Project health overview
CREATE OR REPLACE FUNCTION project_health()
RETURNS TABLE (
  project TEXT,
  total_thoughts BIGINT,
  thoughts_last_7d BIGINT,
  thoughts_last_30d BIGINT,
  avg_importance NUMERIC,
  unresolved_actions BIGINT
)
LANGUAGE sql
AS $$
  SELECT
    t.project,
    COUNT(*) AS total_thoughts,
    COUNT(*) FILTER (WHERE t.created_at > NOW() - INTERVAL '7 days') AS thoughts_last_7d,
    COUNT(*) FILTER (WHERE t.created_at > NOW() - INTERVAL '30 days') AS thoughts_last_30d,
    ROUND(AVG(t.importance), 1) AS avg_importance,
    COUNT(*) FILTER (
      WHERE t.metadata->>'type' = 'action_item'
      AND (t.metadata->>'resolved' IS NULL OR t.metadata->>'resolved' = 'false')
    ) AS unresolved_actions
  FROM thoughts t
  WHERE NOT t.is_deleted
  GROUP BY t.project
  ORDER BY total_thoughts DESC;
$$;

-- Raw metrics for scorecard
CREATE OR REPLACE FUNCTION mcp_raw_metrics(days_back INT DEFAULT 30)
RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
  result JSONB;
  period_start_ts TIMESTAMPTZ := NOW() - (days_back || ' days')::INTERVAL;
BEGIN
  SELECT jsonb_build_object(
    'period_start', period_start_ts,
    'period_end', NOW(),
    'total_thoughts', (SELECT COUNT(*) FROM thoughts WHERE NOT is_deleted),
    'thoughts_in_period', (SELECT COUNT(*) FROM thoughts WHERE NOT is_deleted AND created_at > period_start_ts),
    'avg_thoughts_per_day', ROUND((SELECT COUNT(*)::NUMERIC / GREATEST(days_back, 1) FROM thoughts WHERE NOT is_deleted AND created_at > period_start_ts), 1),
    'days_with_captures', (SELECT COUNT(DISTINCT DATE(created_at)) FROM thoughts WHERE NOT is_deleted AND created_at > period_start_ts),
    'total_searches', (SELECT COUNT(*) FROM agent_audit_log WHERE tool_name = 'search_thoughts' AND created_at > period_start_ts),
    'feedback_total', (SELECT COUNT(*) FROM thought_feedback WHERE feedback_type = 'explicit' AND created_at > period_start_ts),
    'retrieval_precision_pct', COALESCE((SELECT ROUND(AVG(CASE WHEN was_useful THEN 100 ELSE 0 END), 1) FROM thought_feedback WHERE feedback_type = 'explicit' AND created_at > period_start_ts), 0),
    'never_retrieved_pct', COALESCE((SELECT ROUND(COUNT(*) FILTER (WHERE retrieval_count = 0)::NUMERIC / GREATEST(COUNT(*), 1) * 100, 1) FROM thoughts WHERE NOT is_deleted), 0),
    'projects_active', (SELECT ARRAY_AGG(DISTINCT project) FROM thoughts WHERE NOT is_deleted AND created_at > period_start_ts),
    'projects_dormant', (SELECT ARRAY_AGG(DISTINCT project) FROM thoughts WHERE NOT is_deleted AND project NOT IN (SELECT DISTINCT project FROM thoughts WHERE NOT is_deleted AND created_at > period_start_ts)),
    'total_action_items', (SELECT COUNT(*) FROM thoughts WHERE NOT is_deleted AND metadata->>'type' = 'action_item'),
    'resolved_actions', (SELECT COUNT(*) FROM thoughts WHERE NOT is_deleted AND metadata->>'type' = 'action_item' AND metadata->>'resolved' = 'true'),
    'spark_reports_total', (SELECT COUNT(*) FROM spark_reports WHERE created_at > period_start_ts),
    'stale_thoughts_pct', COALESCE((SELECT ROUND(COUNT(*) FILTER (WHERE created_at < NOW() - INTERVAL '30 days')::NUMERIC / GREATEST(COUNT(*), 1) * 100, 1) FROM thoughts WHERE NOT is_deleted), 0),
    'last_capture_ago_hours', COALESCE((SELECT ROUND(EXTRACT(EPOCH FROM NOW() - MAX(created_at)) / 3600, 1) FROM thoughts WHERE NOT is_deleted), 999),
    'total_agents', (SELECT COUNT(*) FROM agents WHERE active),
    'agents_active_in_period', (SELECT COUNT(DISTINCT agent_id) FROM agent_audit_log WHERE created_at > period_start_ts)
  ) INTO result;

  RETURN result;
END;
$$;

-- ── Auto-update timestamp trigger ──────────────────────────

CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER thoughts_updated_at
  BEFORE UPDATE ON thoughts
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at();
