-- Run only with admissions, queue delivery, coordinators, and storage writers drained.
-- Any returned row blocks starting older rendering code. Do not delete or edit the
-- claim to make this query pass; reconcile it under the current release instead.
SELECT step.workspace_id, step.run_id, step.id AS stage_id, task.attempt_id
FROM video_run_steps step
JOIN video_runs run ON run.id = step.run_id AND run.workspace_id = step.workspace_id
LEFT JOIN run_render_tasks task ON task.stage_id = step.id
  AND task.workspace_id = step.workspace_id AND task.run_id = step.run_id
WHERE step.key = 'ASSEMBLING' AND run.state::text NOT IN ('CANCELED', 'PUBLISHED', 'LEARNING')
  AND step.input->'standaloneRender'->>'consumed' IS DISTINCT FROM 'true'
  AND (task.attempt_id IS NOT NULL OR step.input->'standaloneRender' ? 'dispatch');
