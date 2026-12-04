BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE text_recovery_work ADD COLUMN prepared_director_collections uuid[] NOT NULL DEFAULT '{}';
COMMIT;
