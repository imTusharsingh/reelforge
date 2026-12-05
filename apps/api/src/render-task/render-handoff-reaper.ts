import {
  ASSEMBLY_BUDGET_OVERRUN,
  PENDING_RENDER_RECEIPT_HOLD_PREFIX,
  RENDER_RECONCILIATION_REQUIRED,
} from "../modules/runs/run-render-stage.js";
import type { Transaction } from "../modules/runs/runs.types.js";
import type { RenderClaimScope } from "./run-render-claim.js";

export type CleanupTarget = RenderClaimScope & {
  taskArn: string | null;
  launch: unknown;
  stopRequestedAt: Date;
  finalizedUnsent: boolean;
};

/** T3: bounded and independent cleanup selection; never grants a replacement. */
export function claimRenderCleanup(
  db: Pick<Transaction, "$queryRaw">,
  workspaceId: string | null,
): Promise<CleanupTarget[]> {
  return db.$queryRaw<CleanupTarget[]>`
    WITH candidates AS (
      SELECT task.attempt_id,
        (task.dispatch_authorized IS FALSE AND task.task_arn IS NULL) AS unsent, ((task.reap_after <= statement_timestamp() OR
        task.reconciliation_blocked_at IS NOT NULL) AND run.state::text = 'ASSEMBLING'
        AND (run.pause_reason IS NULL OR run.pause_reason IN (${RENDER_RECONCILIATION_REQUIRED}, ${ASSEMBLY_BUDGET_OVERRUN})
          OR starts_with(run.pause_reason, ${PENDING_RENDER_RECEIPT_HOLD_PREFIX}))
        AND step.state::text = 'RUNNING'
        AND step.input->'standaloneRender'->>'attemptId' = task.attempt_id::text
        AND step.input->'standaloneRender'->>'inputChecksumSha256' = task.input_checksum
        AND step.input->'standaloneRender'->>'consumed' = 'false') AS adoptable_current
      FROM run_render_tasks task
      JOIN video_run_steps step ON step.id = task.stage_id
      JOIN video_runs run ON run.id = task.run_id
      WHERE task.reaped_at IS NULL AND task.cleanup_blocked_at IS NULL
        AND (task.dispatch_authorized IS DISTINCT FROM false OR task.task_arn IS NOT NULL
          OR task.stop_requested_at IS NOT NULL OR run.state::text <> 'ASSEMBLING'
          OR step.state::text <> 'RUNNING'
          OR step.input->'standaloneRender'->>'attemptId' IS DISTINCT FROM task.attempt_id::text
          OR step.input->'standaloneRender'->>'consumed' = 'true')
        AND (task.next_reap_at IS NULL OR task.next_reap_at <= statement_timestamp())
        AND (${workspaceId}::uuid IS NULL OR task.workspace_id = ${workspaceId}::uuid)
        AND (
          task.stop_requested_at IS NOT NULL OR task.reap_after <= statement_timestamp()
          OR run.state::text <> 'ASSEMBLING' OR (run.pause_reason IS NOT NULL
            AND run.pause_reason <> ${ASSEMBLY_BUDGET_OVERRUN}
            AND NOT starts_with(run.pause_reason, ${PENDING_RENDER_RECEIPT_HOLD_PREFIX}))
          OR step.state::text <> 'RUNNING'
          OR step.input->'standaloneRender'->>'attemptId' IS DISTINCT FROM task.attempt_id::text
          OR step.input->'standaloneRender'->>'consumed' = 'true'
        )
      ORDER BY coalesce(task.next_reap_at, task.reap_after), task.attempt_id
      LIMIT 10 FOR UPDATE OF run SKIP LOCKED
    )
    UPDATE run_render_tasks task
       SET reaped_at = CASE WHEN candidates.unsent THEN statement_timestamp() ELSE task.reaped_at END,
           adopt_after_expiry = NOT candidates.unsent AND coalesce(candidates.adoptable_current, false) AND
              (task.stop_requested_at IS NULL OR task.adopt_after_expiry),
           stop_requested_at = coalesce(task.stop_requested_at, statement_timestamp()),
           next_reap_at = statement_timestamp() + interval '2 minutes'
      FROM candidates WHERE task.attempt_id = candidates.attempt_id
    RETURNING task.attempt_id AS "attemptId", task.task_arn AS "taskArn",
              task.workspace_id AS "workspaceId", task.run_id AS "runId",
              task.stage_id AS "stageId", task.input_checksum AS "inputChecksumSha256",
              task.launch, task.stop_requested_at AS "stopRequestedAt",
              candidates.unsent AS "finalizedUnsent"
  `;
}
