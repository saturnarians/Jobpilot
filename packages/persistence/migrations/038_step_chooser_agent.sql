-- The agent that asks a user's own AI key for the next button on a form (docs/features/step-chooser.md).
INSERT OR IGNORE INTO agents(id) VALUES ('navigator');

INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES (38,CURRENT_TIMESTAMP);
