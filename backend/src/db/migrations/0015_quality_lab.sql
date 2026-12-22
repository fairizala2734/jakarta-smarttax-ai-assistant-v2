-- 0015_quality_lab.sql
-- Additive, idempotent migration for Centralized Team Quality Lab (Batch 13E, Option B).
-- Rules:
-- - Shared PostgreSQL workspace per JST instance for all active Admin accounts.
-- - NEVER modifies or deletes existing user accounts, conversations, messages, or documents.
-- - NEVER touches document_chunks or pgvector columns/indexes.
-- - All user attribution foreign keys are nullable with ON DELETE SET NULL so permanent
--   account purge in Trash succeeds while preserving team cases, runs, evidence, and audit history.
-- - Executed manually by an authorized operator after verified full backup (never auto-run on startup).

BEGIN;

CREATE TABLE IF NOT EXISTS quality_cases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  objective TEXT NOT NULL DEFAULT '',
  question TEXT NOT NULL,
  theme TEXT NOT NULL DEFAULT 'PBB-P2',
  task_type TEXT NOT NULL DEFAULT 'factual_lookup',
  origin TEXT NOT NULL DEFAULT 'planned_test',
  entry_source TEXT NOT NULL DEFAULT 'internal_admin',
  success_criteria_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  expected_sources_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  expected_calculator_json JSONB,
  requires_partial_disclosure BOOLEAN NOT NULL DEFAULT FALSE,
  tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  curation_json JSONB NOT NULL DEFAULT '{"collections":[],"reference_run_id":null,"preference_pair":null,"approval_history":[]}'::jsonb,
  revision INTEGER NOT NULL DEFAULT 1,
  schema_version TEXT NOT NULL DEFAULT '1.0.0',
  rubric_version TEXT NOT NULL DEFAULT '1.0.0',
  archived_at TIMESTAMPTZ,
  archived_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  archive_reason TEXT,
  created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_quality_cases_archived_updated
  ON quality_cases (archived_at, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_quality_cases_theme_task
  ON quality_cases (theme, task_type);

CREATE INDEX IF NOT EXISTS idx_quality_cases_origin
  ON quality_cases (origin);

CREATE TABLE IF NOT EXISTS quality_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id UUID NOT NULL REFERENCES quality_cases(id) ON DELETE CASCADE,
  run_number INTEGER NOT NULL,
  origin TEXT NOT NULL DEFAULT 'explicit_capture',
  entry_source TEXT NOT NULL DEFAULT 'internal_admin',
  request_id TEXT,
  turn_id TEXT,
  room_id TEXT,
  terminal_status TEXT NOT NULL DEFAULT 'done',
  terminal_error TEXT,
  exact_question TEXT NOT NULL,
  selected_context_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  final_answer TEXT NOT NULL DEFAULT '',
  sources_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  evaluation_trace_json JSONB,
  evidence_completeness TEXT NOT NULL DEFAULT 'missing_trace',
  profile TEXT NOT NULL DEFAULT 'unknown',
  model TEXT NOT NULL DEFAULT 'unknown',
  app_version TEXT NOT NULL DEFAULT 'unknown',
  app_version_provenance TEXT NOT NULL DEFAULT 'unknown',
  build_id TEXT NOT NULL DEFAULT 'unknown',
  build_id_provenance TEXT NOT NULL DEFAULT 'unknown',
  corpus_version TEXT NOT NULL DEFAULT 'unknown',
  corpus_version_provenance TEXT NOT NULL DEFAULT 'unknown',
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  automated_checks_json JSONB,
  schema_version TEXT NOT NULL DEFAULT '1.0.0',
  rubric_version TEXT NOT NULL DEFAULT '1.0.0',
  created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (case_id, run_number)
);

CREATE INDEX IF NOT EXISTS idx_quality_runs_case_number
  ON quality_runs (case_id, run_number ASC);

CREATE INDEX IF NOT EXISTS idx_quality_runs_profile_created
  ON quality_runs (profile, created_at DESC);

CREATE TABLE IF NOT EXISTS quality_assessments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id UUID NOT NULL REFERENCES quality_cases(id) ON DELETE CASCADE,
  run_id UUID NOT NULL REFERENCES quality_runs(id) ON DELETE CASCADE,
  evaluator_id TEXT NOT NULL,
  evaluator_role TEXT NOT NULL DEFAULT 'independent_evaluator',
  evaluator_label TEXT NOT NULL,
  entry_source TEXT NOT NULL DEFAULT 'internal_admin',
  version INTEGER NOT NULL DEFAULT 1,
  supersedes_assessment_id UUID REFERENCES quality_assessments(id) ON DELETE SET NULL,
  rubric_version TEXT NOT NULL DEFAULT '1.0.0',
  schema_version TEXT NOT NULL DEFAULT '1.0.0',
  verdict TEXT NOT NULL DEFAULT 'UNVERIFIED',
  pipeline_status TEXT NOT NULL DEFAULT 'UNVERIFIED',
  end_to_end_quality_status TEXT NOT NULL DEFAULT 'UNVERIFIED',
  blocked_by_incomplete_corpus BOOLEAN NOT NULL DEFAULT FALSE,
  severity TEXT NOT NULL DEFAULT 'NONE',
  summary TEXT NOT NULL DEFAULT '',
  unmapped_notes TEXT,
  import_source TEXT NOT NULL DEFAULT 'manual_form',
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (run_id, evaluator_id, version)
);

CREATE INDEX IF NOT EXISTS idx_quality_assessments_case_run
  ON quality_assessments (case_id, run_id, created_at ASC);

CREATE TABLE IF NOT EXISTS quality_feedbacks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id UUID NOT NULL REFERENCES quality_cases(id) ON DELETE CASCADE,
  run_id UUID NOT NULL REFERENCES quality_runs(id) ON DELETE CASCADE,
  entry_source TEXT NOT NULL DEFAULT 'internal_admin',
  author_role TEXT NOT NULL DEFAULT 'developer',
  author_label TEXT NOT NULL DEFAULT 'Pengembang',
  original_narrative TEXT NOT NULL,
  optional_score DOUBLE PRECISION,
  ai_interpreted_categories_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  version INTEGER NOT NULL DEFAULT 1,
  supersedes_feedback_id UUID REFERENCES quality_feedbacks(id) ON DELETE SET NULL,
  schema_version TEXT NOT NULL DEFAULT '1.0.0',
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_quality_feedbacks_case_run
  ON quality_feedbacks (case_id, run_id, created_at ASC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_quality_feedbacks_supersedes
  ON quality_feedbacks (supersedes_feedback_id)
  WHERE supersedes_feedback_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS quality_corrections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id UUID NOT NULL REFERENCES quality_cases(id) ON DELETE CASCADE,
  run_id UUID NOT NULL REFERENCES quality_runs(id) ON DELETE CASCADE,
  assessment_id UUID REFERENCES quality_assessments(id) ON DELETE SET NULL,
  feedback_id UUID REFERENCES quality_feedbacks(id) ON DELETE SET NULL,
  entry_source TEXT NOT NULL DEFAULT 'internal_admin',
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  source_evidence_checked BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'approved',
  version INTEGER NOT NULL DEFAULT 1,
  supersedes_correction_id UUID REFERENCES quality_corrections(id) ON DELETE SET NULL,
  approved_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  revoked_at TIMESTAMPTZ,
  revoked_reason TEXT,
  schema_version TEXT NOT NULL DEFAULT '1.0.0',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_quality_corrections_case_run
  ON quality_corrections (case_id, run_id, created_at ASC);

CREATE TABLE IF NOT EXISTS quality_comparisons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id UUID NOT NULL REFERENCES quality_cases(id) ON DELETE CASCADE,
  baseline_run_id UUID NOT NULL REFERENCES quality_runs(id) ON DELETE CASCADE,
  candidate_run_id UUID NOT NULL REFERENCES quality_runs(id) ON DELETE CASCADE,
  notes TEXT,
  schema_version TEXT NOT NULL DEFAULT '1.0.0',
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_quality_comparisons_case
  ON quality_comparisons (case_id, created_at DESC);

CREATE TABLE IF NOT EXISTS quality_audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id UUID NOT NULL REFERENCES quality_cases(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  entity_id UUID NOT NULL,
  action TEXT NOT NULL,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  case_revision INTEGER NOT NULL DEFAULT 1,
  entry_source TEXT NOT NULL DEFAULT 'internal_admin',
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_quality_audit_events_case_created
  ON quality_audit_events (case_id, created_at DESC);

CREATE TABLE IF NOT EXISTS quality_idempotency_keys (
  key TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_status INTEGER NOT NULL DEFAULT 200,
  response_json JSONB NOT NULL,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_quality_idempotency_created
  ON quality_idempotency_keys (created_at DESC);

COMMIT;
