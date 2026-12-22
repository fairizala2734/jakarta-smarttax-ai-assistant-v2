-- 0016_chat_feedback.sql
-- Additive, transactional, idempotent migration for Roomchat User Feedback & Admin Feedback Inbox (Tahap 2).
-- Rules:
-- - Independent of 0015_quality_lab.sql; NEVER modifies or deletes existing user accounts, conversations,
--   messages, documents, document_chunks, or pgvector columns/indexes.
-- - Separates private owner/room/message relation (chat_feedback_links) from reviewable feedback payload
--   (chat_feedback_items) via a random UUID.
-- - Enforces uniqueness per (owner_user_id, room_id, message_id) so retries or double clicks never duplicate.
-- - Cascades full payload removal on owner account purge (users -> chat_feedback_links -> trigger -> chat_feedback_items)
--   and on owner withdrawal / 90-day retention cleanup (chat_feedback_items -> chat_feedback_links).
-- - Executed manually by an authorized operator after verified full backup (never auto-run on startup).

BEGIN;

CREATE TABLE IF NOT EXISTS chat_feedback_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vote TEXT NOT NULL CHECK (vote IN ('up', 'down')),
  category TEXT,
  comment TEXT,
  question_text TEXT,
  answer_text TEXT,
  text_excluded BOOLEAN NOT NULL DEFAULT FALSE,
  text_exclusion_reason TEXT,
  theme TEXT NOT NULL DEFAULT 'PBB-P2',
  origin TEXT NOT NULL CHECK (origin IN ('user', 'internal_admin')),
  answer_version TEXT NOT NULL DEFAULT 'unknown',
  answer_version_source TEXT NOT NULL DEFAULT 'unknown',
  submit_app_version TEXT NOT NULL DEFAULT 'unknown',
  build_id TEXT NOT NULL DEFAULT 'unknown',
  corpus_version TEXT NOT NULL DEFAULT 'unknown',
  notice_version TEXT NOT NULL DEFAULT '1.2',
  revision INTEGER NOT NULL DEFAULT 1,
  clicked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_feedback_items_clicked_at
  ON chat_feedback_items (clicked_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_feedback_items_filters
  ON chat_feedback_items (theme, vote, answer_version, origin, clicked_at DESC);

CREATE TABLE IF NOT EXISTS chat_feedback_links (
  feedback_id UUID PRIMARY KEY REFERENCES chat_feedback_items(id) ON DELETE CASCADE,
  owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  room_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  message_content_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (owner_user_id, room_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_feedback_links_owner_created
  ON chat_feedback_links (owner_user_id, created_at DESC);

CREATE OR REPLACE FUNCTION cleanup_orphaned_chat_feedback_item()
RETURNS TRIGGER AS $$
BEGIN
  DELETE FROM chat_feedback_items WHERE id = OLD.feedback_id;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_chat_feedback_links_cleanup_item ON chat_feedback_links;

CREATE TRIGGER trg_chat_feedback_links_cleanup_item
AFTER DELETE ON chat_feedback_links
FOR EACH ROW
EXECUTE FUNCTION cleanup_orphaned_chat_feedback_item();

COMMIT;
