import { RENDER_RECONCILIATION_REQUIRED } from "../modules/runs/run-render-stage.js";
import type { Database } from "../modules/runs/runs.types.js";
import {
  renderAccessDenied,
  renderReconciliationWindowMs,
  type FargateRenderTransport,
} from "./fargate-render.js";
import { dispatchSchema, type RenderDispatch } from "./run-render-claim.js";

type Store = Pick<Database, "$queryRaw" | "runRenderTask">;
type Target = {
  attemptId: string;
  taskArn: string | null;
  launch: unknown;
  stopRequestedAt: Date;
};
type Transport = Pick<FargateRenderTransport, "status" | "stop" | "activeTasks">;

/** An independent, bounded sweep; renderer cleanup never initiates paid AI work. */
export async function reapRenderTasks(
  db: Store,
  transport: (region: string) => Transport,
  workspaceId: string | null = null,
): Promise<{ closed: number; pending: number }> {
  const candidates = await claimStopIntents(db, workspaceId);
  const results = await Promise.all(candidates.map((target) => reapOne(db, target, transport)));
  const closed = results.filter(Boolean).length;
  return { closed, pending: results.length - closed };
}

async function reapOne(
  db: Store,
  target: Target,
  transport: (region: string) => Transport,
): Promise<boolean> {
  const where = {
    attemptId: target.attemptId,
    reapedAt: null,
    stopRequestedAt: { not: null },
    cleanupBlockedAt: null,
  };
  let block = Date.now() >= target.stopRequestedAt.getTime() + renderReconciliationWindowMs;
  try {
    const plan = dispatchSchema.parse(target.launch);
    const stoppedArn = await clean(db, target, plan, transport(plan.region));
    if (stoppedArn) {
      const retired = await db.runRenderTask.updateMany({
        where: { ...where, taskArn: stoppedArn },
        data: { reapedAt: new Date() },
      });
      return retired.count === 1;
    }
  } catch (error) {
    block ||= renderAccessDenied(error);
  }
  if (block)
    await db.runRenderTask
      .updateMany({
        where: { ...where, taskArn: target.taskArn },
        data: { cleanupBlockedAt: new Date() },
      })
      .catch(() => undefined); // Revisit the claimed task after its backoff on write failure.
  return false;
}

function claimStopIntents(db: Store, workspaceId: string | null): Promise<Target[]> {
  return db.$queryRaw<Target[]>`
    WITH candidates AS (
      SELECT task.attempt_id, ((task.reap_after <= statement_timestamp() OR
        task.reconciliation_blocked_at IS NOT NULL) AND run.state::text = 'ASSEMBLING'
        AND (run.pause_reason IS NULL OR run.pause_reason = ${RENDER_RECONCILIATION_REQUIRED})
        AND step.state::text = 'RUNNING'
        AND step.input->'standaloneRender'->>'attemptId' = task.attempt_id::text
        AND step.input->'standaloneRender'->>'consumed' = 'false') AS adoptable_current
      FROM run_render_tasks task
      JOIN video_run_steps step ON step.id = task.stage_id
      JOIN video_runs run ON run.id = task.run_id
      WHERE task.reaped_at IS NULL AND task.cleanup_blocked_at IS NULL
        AND (task.next_reap_at IS NULL OR task.next_reap_at <= statement_timestamp())
        AND (${workspaceId}::uuid IS NULL OR task.workspace_id = ${workspaceId}::uuid)
        AND (
          task.stop_requested_at IS NOT NULL OR task.reap_after <= statement_timestamp()
          OR run.state::text <> 'ASSEMBLING' OR run.pause_reason IS NOT NULL
          OR step.state::text <> 'RUNNING'
          OR step.input->'standaloneRender'->>'attemptId' IS DISTINCT FROM task.attempt_id::text
          OR step.input->'standaloneRender'->>'consumed' = 'true'
        )
      ORDER BY coalesce(task.next_reap_at, task.reap_after), task.attempt_id
      LIMIT 10 FOR UPDATE OF run SKIP LOCKED
    )
    UPDATE run_render_tasks task
       SET adopt_after_expiry = coalesce(candidates.adoptable_current, false) AND
              (task.stop_requested_at IS NULL OR task.adopt_after_expiry),
           stop_requested_at = coalesce(task.stop_requested_at, statement_timestamp()),
           next_reap_at = statement_timestamp() + interval '2 minutes'
      FROM candidates WHERE task.attempt_id = candidates.attempt_id
    RETURNING task.attempt_id AS "attemptId", task.task_arn AS "taskArn",
              task.launch, task.stop_requested_at AS "stopRequestedAt"
  `;
}

async function clean(
  db: Store,
  target: Target,
  plan: RenderDispatch,
  transport: Transport,
): Promise<string | null> {
  const taskArn = target.taskArn ?? (await discoverTask(db, target, plan, transport));
  if (!taskArn) return null;
  target.taskArn = taskArn;
  const status = await transport.status(plan.config, taskArn);
  if (status === "stopped" || status === "failed") return taskArn;
  if (status === "pending") await transport.stop(plan.config, taskArn);
  return null;
}

async function discoverTask(
  db: Store,
  { attemptId }: Target,
  plan: RenderDispatch,
  transport: Transport,
): Promise<string | null> {
  const active = await transport.activeTasks(plan.config, attemptId);
  const arn = active[0];
  if (active.length !== 1 || !arn) return null;
  // An accepted StopTask may remove the ARN from the active list before shutdown.
  // Persist the identity before stopping and leave both ambiguous/racing IDs fenced.
  const saved = await db.runRenderTask.updateMany({
    where: {
      attemptId,
      reapedAt: null,
      cleanupBlockedAt: null,
      stopRequestedAt: { not: null },
      OR: [{ taskArn: null }, { taskArn: arn }],
    },
    data: { taskArn: arn },
  });
  return saved.count === 1 ? arn : null;
}
