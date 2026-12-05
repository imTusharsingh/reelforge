BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE run_render_tasks
  ADD COLUMN IF NOT EXISTS replacement_decision_id uuid,
  ADD COLUMN IF NOT EXISTS replacement_publication_closed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS legacy_writes_closed boolean NOT NULL DEFAULT false;

COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';

-- An older grant never bound the owner decision to an enforceable publication closure.
UPDATE run_render_tasks
SET replacement_authorized_actor_id = NULL
WHERE replacement_authorized_actor_id IS NOT NULL AND replacement_decision_id IS NULL;

COMMIT;
