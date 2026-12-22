-- 0014_account_trash.sql
-- Additive, idempotent migration for Admin Account Trash (30-day recovery window & safe permanent purge).
-- Rules:
-- - NEVER modifies or deletes existing accounts automatically.
-- - NEVER touches documents, document_chunks, or pgvector columns/indexes.
-- - Executed manually by an authorized operator after verified full backup (never auto-run on startup).

BEGIN;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS trashed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS trash_purge_after TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS trash_previous_status TEXT,
  ADD COLUMN IF NOT EXISTS trashed_by UUID,
  ADD COLUMN IF NOT EXISTS trash_cycle_id UUID;

CREATE INDEX IF NOT EXISTS idx_users_trash_purge_after
  ON users (trash_purge_after)
  WHERE trashed_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_users_trash_cycle_id
  ON users (trash_cycle_id)
  WHERE trash_cycle_id IS NOT NULL;

COMMIT;
