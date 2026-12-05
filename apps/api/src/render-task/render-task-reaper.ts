import { renderHandoffEffect } from "./render-handoff-policy.js";
import type { Database } from "../modules/runs/runs.types.js";
import {
  renderAccessDenied,
  renderReconciliationWindowMs,
  type FargateRenderTransport,
} from "./fargate-render.js";
import { dispatchSchema, type RenderDispatch } from "./run-render-claim.js";
import { claimRenderCleanup, transitionRenderTask, type CleanupTarget } from "./render-handoff.js";

type Store = Pick<Database, "$queryRaw" | "$executeRaw" | "runRenderTask">;
type Transport = Pick<FargateRenderTransport, "status" | "stop" | "activeTasks">;

/** An independent, bounded sweep; renderer cleanup never initiates paid AI work. */
export async function reapRenderTasks(
  db: Store,
  transport: (region: string) => Transport,
  workspaceId: string | null = null,
): Promise<{ closed: number; pending: number }> {
  const candidates = await claimRenderCleanup(db, workspaceId);
  const results = await Promise.all(candidates.map((target) => reapOne(db, target, transport)));
  const closed = results.filter(Boolean).length;
  return { closed, pending: results.length - closed };
}

async function reapOne(
  db: Store,
  target: CleanupTarget,
  transport: (region: string) => Transport,
): Promise<boolean> {
  if (target.finalizedUnsent) return true;
  let block = Date.now() >= target.stopRequestedAt.getTime() + renderReconciliationWindowMs;
  try {
    const plan = dispatchSchema.parse(target.launch);
    const stoppedArn = await clean(db, target, plan, transport(plan.region));
    if (
      stoppedArn &&
      renderHandoffEffect({ event: "observe", stopProven: true, verifiedOriginal: false }) ===
        "record-stop"
    )
      return await transitionRenderTask(db, target, {
        type: "observe-stop",
        taskArn: stoppedArn,
        firstOnly: true,
      });
  } catch (error) {
    block ||= renderAccessDenied(error);
  }
  if (block)
    await transitionRenderTask(db, target, {
      type: "block-cleanup",
      taskArn: target.taskArn,
    }).catch(() => undefined); // Revisit after claim backoff if the database is unavailable.
  return false;
}

async function clean(
  db: Store,
  target: CleanupTarget,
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
  target: CleanupTarget,
  plan: RenderDispatch,
  transport: Transport,
): Promise<string | null> {
  const active = await transport.activeTasks(plan.config, target.attemptId);
  const arn = active[0];
  if (active.length !== 1 || !arn) return null;
  // An accepted StopTask may remove the ARN from the active list before shutdown.
  // Persist the identity before stopping and leave both ambiguous/racing IDs fenced.
  return (await transitionRenderTask(db, target, { type: "discover-arn", taskArn: arn }))
    ? arn
    : null;
}
