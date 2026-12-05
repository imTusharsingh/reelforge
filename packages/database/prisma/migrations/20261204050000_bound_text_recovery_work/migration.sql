BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE text_recovery_work ADD COLUMN last_probed_at timestamptz(6) NOT NULL DEFAULT now();
CREATE INDEX text_recovery_work_oldest ON text_recovery_work(workspace_id, last_probed_at, attempt_id);
COMMIT;
