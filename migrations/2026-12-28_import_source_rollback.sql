-- Annule 2026-12-28_import_source.sql (user.is_private est conservée : elle existait avant)
ALTER TABLE import_job DROP COLUMN source_id;
