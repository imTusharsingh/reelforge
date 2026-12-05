BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE run_render_tasks ADD COLUMN cleanup_blocked_at TIMESTAMPTZ(6);
COMMIT;
