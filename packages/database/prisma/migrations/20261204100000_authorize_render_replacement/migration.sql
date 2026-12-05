BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE run_render_tasks ADD COLUMN replacement_authorized_actor_id UUID;
COMMIT;
