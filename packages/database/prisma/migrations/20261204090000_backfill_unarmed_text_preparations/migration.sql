BEGIN;
SET LOCAL lock_timeout = '5s';

-- Preview workers could fold PREPARED while removing its work row.
-- Reindex without modifying evidence, projection, or authorization revision.
INSERT INTO text_recovery_work (workspace_id, attempt_id)
SELECT s.workspace_id, s.id
FROM video_run_steps s
WHERE s.state = 'RUNNING' AND s.key LIKE 'media:text:%'
  AND EXISTS (
    SELECT 1 FROM text_attempt_evidence e
    WHERE e.workspace_id = s.workspace_id AND e.attempt_id = s.id AND e.kind = 'PREPARED')
  AND NOT EXISTS (
    SELECT 1 FROM text_attempt_evidence e
    WHERE e.workspace_id = s.workspace_id AND e.attempt_id = s.id
      AND e.kind IN ('ARMED', 'NOT_DISPATCHED'))
ON CONFLICT (workspace_id, attempt_id) DO NOTHING;

COMMIT;
