-- Batch 13A–13B: Local Accounts, Roles, Sessions, Invitations, Preferences & Consent History
-- Additive, transactional, and idempotent migration for both fresh and existing installations.
-- Does NOT modify vector columns, embeddings, documents, or existing conversation history.

BEGIN;

-- 1. Extend existing users table additively
ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS username_normalized TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_normalized TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS unit_kerja TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'locked_legacy';
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS approved_by UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Backfill normalized email for existing rows without overwriting valid values
UPDATE users
SET email_normalized = lower(btrim(email))
WHERE email_normalized IS NULL AND email IS NOT NULL;

UPDATE users
SET username_normalized = lower(btrim(username))
WHERE username_normalized IS NULL AND username IS NOT NULL;

-- Guard against case-insensitive email or username conflicts before adding unique indexes
DO $$
DECLARE
  email_conflict_count INTEGER;
  username_conflict_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO email_conflict_count
  FROM (
    SELECT email_normalized
    FROM users
    WHERE email_normalized IS NOT NULL
    GROUP BY email_normalized
    HAVING COUNT(*) > 1
  ) dup_email;

  IF email_conflict_count > 0 THEN
    RAISE EXCEPTION 'Migration 0013 aborted: % case-insensitive duplicate email(s) detected in users.', email_conflict_count;
  END IF;

  SELECT COUNT(*) INTO username_conflict_count
  FROM (
    SELECT username_normalized
    FROM users
    WHERE username_normalized IS NOT NULL
    GROUP BY username_normalized
    HAVING COUNT(*) > 1
  ) dup_user;

  IF username_conflict_count > 0 THEN
    RAISE EXCEPTION 'Migration 0013 aborted: % case-insensitive duplicate username(s) detected in users.', username_conflict_count;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_normalized_unique
  ON users (email_normalized)
  WHERE email_normalized IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_normalized_unique
  ON users (username_normalized)
  WHERE username_normalized IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_users_role_status
  ON users (role, status);

-- 2. Extend existing sessions table additively
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS csrf_token_hash TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS idle_expires_at TIMESTAMPTZ;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_agent TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ip_hint TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_sessions_user_active
  ON sessions (user_id, expires_at DESC)
  WHERE revoked_at IS NULL;

-- 3. Per-user preferences & privacy contribution state
CREATE TABLE IF NOT EXISTS user_preferences (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  theme TEXT NOT NULL DEFAULT 'system',
  font_size TEXT NOT NULL DEFAULT 'normal',
  privacy_contribution TEXT NOT NULL DEFAULT 'none',
  privacy_version TEXT NOT NULL DEFAULT '1.0',
  terms_accepted_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Immutable consent & privacy choice change log
CREATE TABLE IF NOT EXISTS user_consent_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  consent_type TEXT NOT NULL,
  choice TEXT NOT NULL,
  policy_version TEXT NOT NULL DEFAULT '1.0',
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_consent_history_user
  ON user_consent_history (user_id, changed_at DESC);

-- 5. Single-use recipient-bound invitations
CREATE TABLE IF NOT EXISTS account_invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  email_normalized TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  token_hash TEXT NOT NULL UNIQUE,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  used_by UUID REFERENCES users(id) ON DELETE SET NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_account_invitations_email
  ON account_invitations (email_normalized, expires_at DESC);

-- 6. Single-use short-lived action tokens (admin-created activation & password reset)
CREATE TABLE IF NOT EXISTS account_action_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_account_action_tokens_user_purpose
  ON account_action_tokens (user_id, purpose, expires_at DESC);

COMMIT;
