-- Read-only preview with the coordinator, reaper, archive writers and queue delivery drained.
-- Bind $1 = workspace UUID, $2 = terminal run UUID, $3 = at most 100 exact object keys.
-- Back up the inventory. Only delete verified exact versions listed by the preview.
WITH target AS (
  SELECT id, workspace_id FROM video_runs
  WHERE workspace_id = $1::uuid AND id = $2::uuid
    AND (
      (state::text IN ('CANCELED', 'PUBLISHED') AND pause_reason IS NULL)
      OR (state::text = 'PUBLISHED' AND pause_reason = 'PUBLISH_DRY_RUN')
    )
    AND NOT EXISTS (
      SELECT 1 FROM run_render_tasks task
      WHERE task.workspace_id = $1::uuid AND task.run_id = $2::uuid
        AND task.reaped_at IS NULL
    )
)
SELECT DISTINCT candidate.object_key
FROM target, unnest($3::text[]) AS candidate(object_key)
WHERE cardinality($3::text[]) BETWEEN 1 AND 100
  AND candidate.object_key ~ ('^runs/render-output/' || target.id::text || '/[0-9a-f]{64}$')
  AND NOT EXISTS (
    SELECT 1 FROM video_run_steps step
    WHERE step.workspace_id = target.workspace_id AND (
      jsonb_path_exists(step.output, '$.** ? (@ == $objectKey)',
        jsonb_build_object('objectKey', candidate.object_key))
      OR jsonb_path_exists(step.artifacts, '$.** ? (@ == $objectKey)',
        jsonb_build_object('objectKey', candidate.object_key))
      OR jsonb_path_exists(step.input, '$.** ? (@ == $objectKey)',
        jsonb_build_object('objectKey', candidate.object_key))
    )
  )
ORDER BY candidate.object_key;
