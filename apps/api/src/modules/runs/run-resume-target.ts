import { ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { ECSClient } from "@aws-sdk/client-ecs";
import { FargateRenderTransport } from "../../render-task/fargate-render.js";
import {
  dispatchSchema,
  parkedRenderTask,
  renderTaskIdentity,
} from "../../render-task/run-render-claim.js";
import { InvalidRenderOutput } from "../../render-task/render-task-result.js";
import { StorageObjectNotFoundError } from "../asset/storage/storage.port.js";
import { RENDER_RECONCILIATION_REQUIRED, RENDER_SHUTDOWN_CONFIRMED } from "./run-render-stage.js";
import type { RunsService } from "./runs.service.js";
import type { Context, Run } from "./runs.types.js";

const resumableStoppedStages = [
  "PLANNING",
  "SCRIPTING",
  "SHOT_PLANNING",
  "GENERATING",
  "ASSEMBLING",
  "CRITIC",
  "AWAITING_APPROVAL",
];

export function resumeTarget(current: Run): Run["state"] {
  if (current.state === "PAUSED_BUDGET") return "GENERATING";
  const clearedStop =
    current.pauseReason === "EMERGENCY_STOP" && resumableStoppedStages.includes(current.state);
  const abandoned = current.pauseReason === "OPERATOR_ABANDONED";
  const resolved =
    current.pauseReason?.startsWith("RECONCILE_REQUIRED") &&
    ["SCRIPTING", "SHOT_PLANNING", "GENERATING", "ASSEMBLING", "CRITIC"].includes(current.state);
  const renderReady =
    current.state === "ASSEMBLING" &&
    [RENDER_RECONCILIATION_REQUIRED, RENDER_SHUTDOWN_CONFIRMED].includes(current.pauseReason ?? "");
  if (clearedStop || resolved || abandoned || renderReady) return current.state;
  if (current.state === "NEEDS_HUMAN") return "GENERATING";
  throw new ConflictException("Run cannot resume");
}

type ParkedTask = NonNullable<Awaited<ReturnType<typeof parkedRenderTask>>>;

/**
 * Verification is read-only for an adoptable result. A revoked claim can only
 * record proven shutdown; checking it never enqueues a replacement.
 */
export async function checkParkedRender(
  runs: RunsService,
  context: Context,
  run: Run,
  checkOriginalRender: boolean,
): Promise<boolean> {
  const required = run.pauseReason === RENDER_RECONCILIATION_REQUIRED;
  const confirmed = run.pauseReason === RENDER_SHUTDOWN_CONFIRMED;
  if (!required && !confirmed && !checkOriginalRender) return false;
  if (context.role !== "OWNER")
    throw new ForbiddenException("Workspace owner required to check the saved render");
  // A retried Check must never be reinterpreted as permission to replace a stopped task.
  if (confirmed) return checkOriginalRender;
  if (!required) throw new ConflictException("There is no held original render to check.");
  if (!checkOriginalRender)
    throw new ConflictException("Check the original render before resuming.");
  const task = await parkedRenderTask(runs.store, context, run);
  if (!task) throw new ConflictException("The original render is no longer available to check.");
  if (!task.adoptAfterExpiry) {
    await confirmRenderShutdown(runs, context, run, task);
    return true;
  }
  const available = await runs.artifacts
    .hasVerifiedRenderCompletion(task.scope)
    .catch((error: unknown) => {
      if (error instanceof InvalidRenderOutput || error instanceof StorageObjectNotFoundError)
        throw new ConflictException("The saved render is missing media or could not be verified.");
      throw new ServiceUnavailableException(
        "Couldn’t read the saved render. Check storage access and try again.",
      );
    });
  if (!available)
    throw new ConflictException(
      "No saved completion yet. Check the original task in ECS before checking again.",
    );
  return false;
}

async function confirmRenderShutdown(
  runs: RunsService,
  context: Context,
  run: Run,
  task: ParkedTask,
): Promise<void> {
  const { taskArn } = task;
  if (!taskArn)
    throw new ConflictException(
      "No original ECS task ARN is recorded. Check task visibility in ECS.",
    );
  if (!task.reapedAt) await requireStopped(task, taskArn);
  const reason = RENDER_SHUTDOWN_CONFIRMED;
  const result = await runs.store.mutate(
    context,
    run.id,
    "render_shutdown_confirmed",
    async (db, current, tx) => {
      if (
        current.revision !== run.revision ||
        current.state !== "ASSEMBLING" ||
        current.pauseReason !== RENDER_RECONCILIATION_REQUIRED
      )
        throw new ConflictException("Run changed while checking the original render");
      const where = {
        ...renderTaskIdentity(task.scope),
        taskArn,
        adoptAfterExpiry: false,
        stopRequestedAt: { not: null },
      };
      const saved = await tx.runRenderTask.updateMany({
        where: { ...where, reapedAt: null },
        data: { reapedAt: new Date() },
      });
      if (
        !saved.count &&
        !(await tx.runRenderTask.findFirst({
          where: { ...where, reapedAt: { not: null } },
          select: { attemptId: true },
        }))
      )
        throw new ConflictException("The original ECS task changed");
      await db.videoRun.updateMany({ where: { id: run.id }, data: { pauseReason: reason } });
      return { value: null, payload: { reason }, stepId: task.scope.stageId };
    },
  );
  await runs.events?.publish(result.event);
}

async function requireStopped(task: ParkedTask, taskArn: string): Promise<void> {
  const { config, region } = dispatchSchema.parse(task.launch);
  const client = new ECSClient({ region, maxAttempts: 2 });
  try {
    const status = await new FargateRenderTransport(client).status(config, taskArn);
    if (status === "stopped" || status === "failed") return;
  } catch {
    throw new ServiceUnavailableException(
      "Couldn’t read the original ECS task. Check ECS permissions and try again.",
    );
  } finally {
    client.destroy();
  }
  throw new ConflictException("The original ECS task has not been confirmed stopped.");
}
