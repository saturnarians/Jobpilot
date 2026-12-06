-- Google sign-in (OpenID Connect) and roles. See docs/features/google-sign-in.md.
-- JobPilot keeps only Google's stable subject id and the email it reported. No Google access or refresh tokens
-- are stored: the code exchange happens once at sign-in, and JobPilot then issues its own session.

ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'USER' CHECK (role IN ('USER','ADMIN'));
-- A suspended user cannot sign in, and existing sessions and extension tokens stop resolving.
ALTER TABLE users ADD COLUMN suspended_at TEXT;
-- When the person last proved who they are. Renewal copies it forward, so it is never reset by a stolen session.
ALTER TABLE sessions ADD COLUMN authenticated_at TEXT;

CREATE TABLE IF NOT EXISTS oauth_identities (
  provider TEXT NOT NULL CHECK (provider IN ('google')),
  -- The ID token's `sub`: stable per Google account, unlike the email address.
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_login_at TEXT NOT NULL,
  PRIMARY KEY (provider, subject)
);
CREATE UNIQUE INDEX IF NOT EXISTS oauth_identities_user_provider_idx ON oauth_identities(user_id, provider);

-- One row per sign-in attempt, single use, ten-minute lifetime. Keyed by a hash of `state`, so a leaked
-- database row cannot be replayed as a callback. The PKCE verifier never leaves the server.
CREATE TABLE IF NOT EXISTS oauth_login_states (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('google')),
  code_verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  return_to TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Append-only record of admin actions. `target_user_id` is deliberately not a foreign key, so the trail
-- survives account deletion (it holds an opaque id only, no profile data).
CREATE TABLE IF NOT EXISTS admin_audit_log (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target_user_id TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_audit_log_created_idx ON admin_audit_log(created_at);

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (18, CURRENT_TIMESTAMP);
