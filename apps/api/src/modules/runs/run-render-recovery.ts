import { Prisma } from "@reelforge/database";
import { ReceiptPublicationPending } from "../../render-task/stored-render-task.js";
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
  const legacy = run.pauseReason === "LOCAL_RENDER_FAILED" && checkOriginalRender;
  if (!required && !confirmed && !legacy)
    throw new ConflictException("There is no held original render to check.");
  const task = await parkedRenderTask(runs.store, context, run);
  if (!task) throw new ConflictException("The original render is no longer available to check.");
  if (legacy) {
    await repairPreviewFailure(runs, context, run, task);
    return true;
  }
  if (retireOriginalRender && retireOriginalRender !== task.scope.attemptId)
    throw new ConflictException("Only the displayed exact render can be retired.");
  if (confirmed && !replaceStoppedRender) {
    if (checkOriginalRender && task.verifyBeforeReplacement) {
      if ((await verifyOriginal(runs, task, true, true)) !== "valid")
        throw new ConflictException(
          "No verified completion is available for this stopped render. You can check again without authorizing a replacement.",
        );
      await resumeStoppedRender(runs, context, run, task, true);
    }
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
  return checkAdoptableRender(runs, context, run, task);
}

async function checkAdoptableRender(
  runs: RunsService,
  context: Context,
  run: Run,
  task: ParkedTask,
): Promise<boolean> {
  let outcome = await verifyOriginal(runs, task, !!task.reapedAt, true);
  if (outcome === "absent" && !task.reapedAt)
    throw new ConflictException(
      "No saved completion yet. Once the original ECS task stops, you can explicitly retire it.",
    );
  if (outcome === "invalid" && !task.reapedAt) {
    const arn = await stoppedArn(runs, task);
    outcome = await verifyOriginal(runs, task, true, true);
    if (outcome === "valid") {
      await resumeStoppedRender(runs, context, run, task, true, arn);
      return true;
    }
  }
  if (outcome === "absent")
    throw new ConflictException(
      "No saved completion could be verified. Check for missing media. You can explicitly retire the stopped render.",
    );
  if (outcome === "invalid")
    throw new ConflictException(
      "The saved render is missing media or could not be verified. You can retire it after confirmed shutdown.",
    );
  return false;
}

/** Reopen only the original preview coordinator's two stopped-task failures. */
async function repairPreviewFailure(
  runs: RunsService,
  context: Context,
  run: Run,
  task: ParkedTask,
): Promise<void> {
  const taskArn = await stoppedArn(runs, task);
  const reason = task.adoptAfterExpiry ? RENDER_RECONCILIATION_REQUIRED : RENDER_SHUTDOWN_CONFIRMED;
  const saved = await runs.store.mutate(
    context,
    run.id,
    "render_preview_recovered",
    async (db, current, tx) => {
      assertRenderRevision(run, current, "LOCAL_RENDER_FAILED");
      const exact = await parkedRenderTask({ db: tx, scoped: () => db }, context, current);
      if (
        !exact ||
        exact.scope.attemptId !== task.scope.attemptId ||
        exact.scope.inputChecksumSha256 !== task.scope.inputChecksumSha256
      )
        throw new ConflictException("The saved preview render changed");
      const held = await tx.runRenderTask.updateMany({
        where: {
          ...renderTaskIdentity(task.scope),
          taskArn,
          adoptAfterExpiry: task.adoptAfterExpiry,
          verifyBeforeReplacement: task.verifyBeforeReplacement,
          stopRequestedAt: { not: null },
        },
        data: {
          reapedAt: exact.reapedAt ?? new Date(),
          reconciliationBlockedAt: new Date(),
          replacementAuthorizedActorId: null,
        },
      });
      if (!held.count) throw new ConflictException("The original render changed");
      const stage = await db.videoRunStep.updateMany({
        where: { id: task.scope.stageId, runId: run.id, state: "FAILED" },
        data: { state: "RUNNING", finishedAt: null, error: Prisma.DbNull },
      });
      if (!stage.count) throw new ConflictException("The failed assembly changed");
      await db.videoRun.updateMany({ where: { id: run.id }, data: { pauseReason: reason } });
      return {
        value: null,
        payload: { reason, attemptId: task.scope.attemptId },
        stepId: task.scope.stageId,
      };
    },
  );
  await runs.events?.publish(saved.event);
}

async function verifyOriginal(
  runs: RunsService,
  task: ParkedTask,
  recoverStaged = false,
  restorePublication = false,
): Promise<"valid" | "absent" | "invalid"> {
  try {
    return (await runs.artifacts.hasVerifiedRenderCompletion(
      task.scope,
      recoverStaged,
      restorePublication,
    ))
      ? "valid"
      : "absent";
  } catch (error) {
    if (error instanceof ReceiptPublicationPending)
      throw new ConflictException(
        "The original render has a receipt write outstanding. Check original render to recover its saved receipt before replacing it.",
      );
    if (
      !recoverStaged &&
      (error instanceof InvalidRenderOutput || error instanceof StorageObjectNotFoundError)
    )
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
  observedStoppedArn?: string,
): Promise<void> {
  const saved = await runs.store.mutate(context, run.id, "resumed", async (db, current, tx) => {
    assertRenderRevision(
      run,
      current,
      observedStoppedArn ? RENDER_RECONCILIATION_REQUIRED : RENDER_SHUTDOWN_CONFIRMED,
    );
    await assertAssemblyResumable(db, current);
    if (await unresolvedSubmissionHold(db, tx, current))
      throw new ConflictException("Reconcile existing provider work before replacing the render.");
    const authorized = await tx.runRenderTask.updateMany({
      where: {
        ...renderTaskIdentity(task.scope),
        taskArn: observedStoppedArn ?? task.taskArn,
        adoptAfterExpiry: task.adoptAfterExpiry,
        verifyBeforeReplacement: task.verifyBeforeReplacement,
        ...(observedStoppedArn ? { stopRequestedAt: { not: null } } : { reapedAt: { not: null } }),
        replacementAuthorizedActorId: null,
      },
      data: adopt
        ? {
            adoptAfterExpiry: true,
            verifyBeforeReplacement: false,
            ...(observedStoppedArn && { reapedAt: task.reapedAt ?? new Date() }),
          }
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
