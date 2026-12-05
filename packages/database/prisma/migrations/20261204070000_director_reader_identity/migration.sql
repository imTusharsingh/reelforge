BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE text_recovery_work
  ADD COLUMN director_reader_identities jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN director_collection_cleanup uuid[] NOT NULL DEFAULT '{}';
COMMIT;
