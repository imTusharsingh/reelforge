BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE run_render_tasks ADD COLUMN IF NOT EXISTS verify_before_replacement BOOLEAN NOT NULL DEFAULT false;
COMMIT;
