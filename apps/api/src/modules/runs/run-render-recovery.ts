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
import { unresolvedSubmissionHold } from "./run-outcomes.js";
import {
  assertAssemblyResumable,
  RENDER_RECONCILIATION_REQUIRED,
  RENDER_SHUTDOWN_CONFIRMED,
} from "./run-render-stage.js";
import type { RunsService } from "./runs.service.js";
import type { Context, Run } from "./runs.types.js";
import { saveResume } from "./wake/wake-queue.js";

type ParkedTask = NonNullable<Awaited<ReturnType<typeof parkedRenderTask>>>;
export type RenderRecoveryRequest = {
  checkOriginalRender?: true | undefined;
  retireOriginalRender?: string | undefined;
  replaceStoppedRender?: string | undefined;
};

/** Checking, retiring and authorizing a paid replacement are separate owner actions. */
export async function checkParkedRender(
  runs: RunsService,
  context: Context,
  run: Run,
  action: RenderRecoveryRequest,
): Promise<boolean> {
  const required = run.pauseReason === RENDER_RECONCILIATION_REQUIRED;
  const confirmed = run.pauseReason === RENDER_SHUTDOWN_CONFIRMED;
  const { checkOriginalRender, retireOriginalRender, replaceStoppedRender } = action;
  if (
    !required &&
    !confirmed &&
    !checkOriginalRender &&
    !retireOriginalRender &&
    !replaceStoppedRender
  )
    return false;
  if (context.role !== "OWNER")
    throw new ForbiddenException("Workspace owner required to recover the saved render");
  if (confirmed && !replaceStoppedRender && !checkOriginalRender && !retireOriginalRender)
    throw new ConflictException("Explicitly authorize a replacement for the stopped render.");
  if (!required && !confirmed)
    throw new ConflictException("There is no held original render to check.");
  const task = await parkedRenderTask(runs.store, context, run);
  if (!task) throw new ConflictException("The original render is no longer available to check.");
  if (retireOriginalRender && retireOriginalRender !== task.scope.attemptId)
    throw new ConflictException("Only the displayed exact render can be retired.");
  if (confirmed && !replaceStoppedRender) {
    if (
      checkOriginalRender &&
      task.verifyBeforeReplacement &&
      (await verifyOriginal(runs, task, true)) === "valid"
    )
      await resumeStoppedRender(runs, context, run, task, true);
    return true;
  }
  if (replaceStoppedRender) {
    await authorizeRenderReplacement(runs, context, run, task, replaceStoppedRender);
    return true;
  }
  if (!checkOriginalRender && !retireOriginalRender)
    throw new ConflictException("Check the original render before resuming.");
  if (!task.adoptAfterExpiry || retireOriginalRender) {
    await confirmRenderRetirement(runs, context, run, task);
    return true;
  }
  const outcome = await verifyOriginal(runs, task);
  if (outcome === "absent")
    throw new ConflictException(
      "No saved completion yet. Once the original ECS task stops, you can explicitly retire it.",
    );
  if (outcome === "invalid")
    throw new ConflictException(
      "The saved render is missing media or could not be verified. You can retire it after confirmed shutdown.",
    );
  return false;
}

async function verifyOriginal(
  runs: RunsService,
  task: ParkedTask,
  recoverStaged = false,
): Promise<"valid" | "absent" | "invalid"> {
  try {
    return (await runs.artifacts.hasVerifiedRenderCompletion(task.scope, recoverStaged))
      ? "valid"
      : "absent";
  } catch (error) {
    if (error instanceof InvalidRenderOutput || error instanceof StorageObjectNotFoundError)
      return "invalid";
    throw new ServiceUnavailableException(
      "Couldn’t read the saved render. Check storage access and try again.",
    );
  }
}

async function confirmRenderRetirement(
  runs: RunsService,
  context: Context,
  run: Run,
  task: ParkedTask,
): Promise<void> {
  const taskArn = await stoppedArn(runs, task);
  // Verify after proving shutdown, so a last-moment valid completion cannot be discarded.
  if (task.adoptAfterExpiry && (await verifyOriginal(runs, task)) === "valid")
    throw new ConflictException("The original render is complete. Check and adopt it instead.");
  const { workspaceId, runId, stageId, attemptId, inputChecksum } = renderTaskIdentity(task.scope);
  const reason = RENDER_SHUTDOWN_CONFIRMED;
  const result = await runs.store.mutate(
    context,
    run.id,
    "render_shutdown_confirmed",
    async (db, current, tx) => {
      assertRenderRevision(run, current, RENDER_RECONCILIATION_REQUIRED);
      const retired = await tx.$executeRaw`
      UPDATE run_render_tasks
      SET reaped_at = coalesce(reaped_at, statement_timestamp()), verify_before_replacement = adopt_after_expiry, adopt_after_expiry = false
      WHERE workspace_id = ${workspaceId}::uuid AND run_id = ${runId}::uuid AND stage_id = ${stageId}::uuid
        AND attempt_id = ${attemptId}::uuid AND input_checksum = ${inputChecksum}
        AND task_arn = ${taskArn} AND stop_requested_at IS NOT NULL
        AND adopt_after_expiry = ${task.adoptAfterExpiry}
    `;
      if (!retired) throw new ConflictException("The original ECS task changed");
      await db.videoRun.updateMany({ where: { id: run.id }, data: { pauseReason: reason } });
      return { value: null, payload: { reason, attemptId }, stepId: stageId };
    },
  );
  await runs.events?.publish(result.event);
}

async function authorizeRenderReplacement(
  runs: RunsService,
  context: Context,
  run: Run,
  task: ParkedTask,
  attemptId: string,
): Promise<void> {
  if (
    run.pauseReason !== RENDER_SHUTDOWN_CONFIRMED ||
    task.scope.attemptId !== attemptId ||
    !task.reapedAt ||
    !task.taskArn ||
    task.adoptAfterExpiry
  )
    throw new ConflictException("Only the exact confirmed stopped render can be replaced.");
  const adopt =
    task.verifyBeforeReplacement && (await verifyOriginal(runs, task, true)) === "valid";
  await resumeStoppedRender(runs, context, run, task, adopt);
}

async function resumeStoppedRender(
  runs: RunsService,
  context: Context,
  run: Run,
  task: ParkedTask,
  adopt: boolean,
): Promise<void> {
  const saved = await runs.store.mutate(context, run.id, "resumed", async (db, current, tx) => {
    assertRenderRevision(run, current, RENDER_SHUTDOWN_CONFIRMED);
    await assertAssemblyResumable(db, current);
    if (await unresolvedSubmissionHold(db, tx, current))
      throw new ConflictException("Reconcile existing provider work before replacing the render.");
    const authorized = await tx.runRenderTask.updateMany({
      where: {
        ...renderTaskIdentity(task.scope),
        taskArn: task.taskArn,
        adoptAfterExpiry: false,
        verifyBeforeReplacement: task.verifyBeforeReplacement,
        reapedAt: { not: null },
        replacementAuthorizedActorId: null,
      },
      data: adopt
        ? { adoptAfterExpiry: true, verifyBeforeReplacement: false }
        : { replacementAuthorizedActorId: context.userId },
    });
    if (!authorized.count) throw new ConflictException("The stopped render changed");
    await saveResume(db, current, "ASSEMBLING", context.userId);
    return {
      value: null,
      payload: {
        ...(adopt
          ? { adoptedOriginal: task.scope.attemptId }
          : { replacementOf: task.scope.attemptId }),
        from: "ASSEMBLING",
        to: "ASSEMBLING",
        actorId: context.userId,
      },
      stepId: task.scope.stageId,
    };
  });
  await runs.events?.publish(saved.event);
  await runs.enqueue(context, await runs.store.get(context, run.id));
}

function assertRenderRevision(run: Run, current: Run, reason: string): void {
  if (
    current.revision !== run.revision ||
    current.state !== "ASSEMBLING" ||
    current.pauseReason !== reason
  )
    throw new ConflictException("Run changed while checking the original render");
}

async function stoppedArn(runs: RunsService, task: ParkedTask): Promise<string> {
  if (task.taskArn && task.reapedAt) return task.taskArn;
  const { config, region } = dispatchSchema.parse(task.launch);
  const client = new ECSClient({ region, maxAttempts: 2 });
  try {
    const transport = new FargateRenderTransport(client);
    const taskArn = task.taskArn ?? (await discoverOriginalArn(runs, task, transport, config));
    const status = await transport.status(config, taskArn);
    if (status === "stopped" || status === "failed") return taskArn;
    throw new ConflictException("The original ECS task has not been confirmed stopped.");
  } catch (error) {
    if (error instanceof ConflictException) throw error;
    throw new ServiceUnavailableException(
      "Couldn’t read the original ECS task. Check ECS permissions and try again.",
    );
  } finally {
    client.destroy();
  }
}

async function discoverOriginalArn(
  runs: RunsService,
  task: ParkedTask,
  transport: FargateRenderTransport,
  config: unknown,
): Promise<string> {
  const matches = await transport.activeTasks(config, task.scope.attemptId);
  const taskArn = matches[0];
  if (matches.length !== 1 || !taskArn)
    throw new ConflictException(
      "Could not identify exactly one original ECS task. No task was retired.",
    );
  const where = {
    ...renderTaskIdentity(task.scope),
    stopRequestedAt: { not: null },
    reapedAt: null,
  };
  const saved = await runs.store.db.runRenderTask.updateMany({
    where: { ...where, taskArn: null },
    // One fresh cleanup opportunity now that identity is known. Do not extend the stop deadline.
    data: { taskArn, cleanupBlockedAt: null, nextReapAt: null },
  });
  if (
    !saved.count &&
    !(await runs.store.db.runRenderTask.findFirst({
      where: { ...where, taskArn },
      select: { attemptId: true },
    }))
  )
    throw new ConflictException("The original ECS task changed");
  return taskArn;
}
