-- Word CVs get a PDF copy at upload (docs/features/cv-files.md): the PDF is what users download and what JobPilot
-- attaches to applications. NULL for PDF uploads (the original is already the PDF) and for Word files uploaded where
-- no converter is configured (development only; production refuses those uploads).
ALTER TABLE cv_documents ADD COLUMN pdf_storage_key TEXT;
ALTER TABLE cv_documents ADD COLUMN pdf_size_bytes INTEGER;
ALTER TABLE cv_documents ADD COLUMN pdf_sha256 TEXT;

INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES (40,CURRENT_TIMESTAMP);
