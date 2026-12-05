-- Run before enabling hosted (Fargate) execution, with admissions and workers drained.
-- Any returned row blocks the cutover: that unfinished run still pins a paid clip,
-- narration or music receipt (or a saved render input) under the 14-day `runs/draft/`
-- namespace, which lifecycle and application cleanup can expire during a later hold.
-- Finish or cancel the run on the current path first. Never repurchase missing input.
SELECT step.workspace_id, step.run_id, step.id AS step_id, step.key, run.state::text AS run_state
FROM video_run_steps step
JOIN video_runs run ON run.id = step.run_id AND run.workspace_id = step.workspace_id
WHERE run.state::text NOT IN ('CANCELED', 'PUBLISHED', 'LEARNING')
  AND (step.key LIKE 'shot-%' OR step.key IN ('media:narration', 'media:music', 'ASSEMBLING'))
  AND (step.input::text LIKE '%"runs/draft/%' OR coalesce(step.output::text, '') LIKE '%"runs/draft/%')
ORDER BY step.workspace_id, step.run_id, step.key;
