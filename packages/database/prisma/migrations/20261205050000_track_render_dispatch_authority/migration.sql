BEGIN;
SET LOCAL lock_timeout = '5s';
-- NULL deliberately leaves older admissions ambiguous.
ALTER TABLE run_render_tasks ADD COLUMN dispatch_authorized boolean;
COMMIT;
