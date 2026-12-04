import type { Database } from "../modules/runs/runs.types.js";
import type { FargateRenderTransport } from "./fargate-render.js";
import { dispatchSchema, type RenderDispatch } from "./run-render-claim.js";

type Store = Pick<Database, "$queryRaw" | "runRenderTask">;
type Target = {
  attemptId: string;
  taskArn: string | null;
  launch: unknown;
  reapAfter: Date;
  adoptAfterExpiry: boolean;
};
type Transport = Pick<FargateRenderTransport, "status" | "stop" | "activeTasks">;

/** An independent, bounded sweep; renderer cleanup never initiates paid AI work. */
export async function reapRenderTasks(
  db: Store,
  transport: (region: string) => Transport,
  workspaceId: string | null = null,
): Promise<{ closed: number; pending: number }> {
  const candidates = await claimStopIntents(db, workspaceId);
  const results = await Promise.all(
    candidates.map(async (target): Promise<boolean> => {
      try {
        const plan = dispatchSchema.parse(target.launch);
        if (!(await clean(target, plan, transport(plan.region)))) return false;
        await db.runRenderTask.updateMany({
          where: { attemptId: target.attemptId, reapedAt: null, stopRequestedAt: { not: null } },
          data: { reapedAt: new Date() },
        });
        return true;
      } catch {
        return false;
      }
    }),
  );
  const closed = results.filter(Boolean).length;
  return { closed, pending: results.length - closed };
}

function claimStopIntents(db: Store, workspaceId: string | null): Promise<Target[]> {
  return db.$queryRaw<Target[]>`
    WITH candidates AS (
      SELECT task.attempt_id, (task.reap_after <= statement_timestamp() AND
        run.state::text = 'ASSEMBLING' AND run.pause_reason IS NULL AND step.state::text = 'RUNNING'
        AND step.input->'standaloneRender'->>'attemptId' = task.attempt_id::text
        AND step.input->'standaloneRender'->>'consumed' = 'false') AS expired_current
      FROM run_render_tasks task
      JOIN video_run_steps step ON step.id = task.stage_id
      JOIN video_runs run ON run.id = task.run_id
      WHERE task.reaped_at IS NULL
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
       SET adopt_after_expiry = coalesce(candidates.expired_current, false) AND
              (task.stop_requested_at IS NULL OR task.adopt_after_expiry),
           stop_requested_at = coalesce(task.stop_requested_at, statement_timestamp()),
           next_reap_at = statement_timestamp() + interval '2 minutes'
      FROM candidates WHERE task.attempt_id = candidates.attempt_id
    RETURNING task.attempt_id AS "attemptId", task.task_arn AS "taskArn",
              task.launch, task.reap_after AS "reapAfter", task.adopt_after_expiry AS "adoptAfterExpiry"
  `;
}

async function clean(target: Target, plan: RenderDispatch, transport: Transport): Promise<boolean> {
  if (target.taskArn) {
    const status = await transport.status(plan.config, target.taskArn);
    if (status === "stopped" || status === "failed") return true;
    if (status === "pending") {
      await transport.stop(plan.config, target.taskArn);
      return false;
    }
  }
  // Recover a launch accepted before an ACK was journaled (including a cancel race).
  const active = await transport.activeTasks(plan.config, target.attemptId);
  for (const arn of active) await transport.stop(plan.config, arn);
  // Absence from the active list cannot prove a known task stopped writing (e.g. desired STOPPED).
  if (target.taskArn && target.adoptAfterExpiry) return false;
  // Allow AWS discovery to catch up after the last permitted launch.
  return active.length === 0 && Date.now() > target.reapAfter.getTime() + 5 * 60_000;
}
