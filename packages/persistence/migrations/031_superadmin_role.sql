-- SUPERADMIN manages admins (docs/operations/admin-guide.md). SQLite cannot alter a CHECK, so the column is swapped;
-- that avoids rebuilding users, which most tables reference.
ALTER TABLE users ADD COLUMN role_new TEXT NOT NULL DEFAULT 'USER' CHECK (role_new IN ('USER','ADMIN','SUPERADMIN'));
UPDATE users SET role_new = role;
ALTER TABLE users DROP COLUMN role;
ALTER TABLE users RENAME COLUMN role_new TO role;

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (31, CURRENT_TIMESTAMP);
