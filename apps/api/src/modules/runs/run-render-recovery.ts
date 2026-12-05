import { renderHandoffEffect } from "../../render-task/render-handoff-policy.js";
import { randomUUID } from "node:crypto";
import { referenceForWriter } from "../../render-task/render-task-protocol.js";
import { transitionRenderTask } from "../../render-task/render-handoff.js";
import { reopenLegacyRender } from "../../render-task/render-preview-operator.js";
import { ReceiptPublicationPending } from "../../render-task/stored-render-task.js";
import { ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { ECSClient } from "@aws-sdk/client-ecs";
import { FargateRenderTransport, renderWriterForConfig } from "../../render-task/fargate-render.js";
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
      if ((await verifyOriginal(runs, task, true)) !== "valid")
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
  if (retireOriginalRender) {
    await confirmRenderRetirement(runs, context, run, task);
    return true;
  }
  if (!task.adoptAfterExpiry) {
    if (!task.reapedAt)
      await recordObservedStop(runs, context, run, task, await stoppedArn(runs, task));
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
  if (task.reapedAt) {
    if ((await verifyOriginal(runs, task, true)) === "valid") return false;
    throw new ConflictException(
      "No saved completion could be verified. Check for missing media. You can explicitly retire the stopped render.",
    );
  }
  const primary = await verifyOriginal(runs, task);
  if (primary === "valid") return false;
  const observed = await originalTaskStatus(runs, task);
  if (observed.status === "pending")
    throw new ConflictException(
      "No saved completion yet. Once the original ECS task stops, you can explicitly retire it.",
    );
  if (observed.status === "unknown")
    throw new ConflictException("The original ECS task has not been confirmed stopped.");
  const { taskArn } = observed;
  const verified = await verifyOriginal(runs, task, true).catch(async (error: unknown) => {
    await recordObservedStop(runs, context, run, task, taskArn);
    throw error;
  });
  if (verified === "valid") {
    await resumeStoppedRender(runs, context, run, task, true, taskArn);
    return true;
  }
  await recordObservedStop(runs, context, run, task, taskArn);
  throw new ConflictException(
    "No saved completion could be verified. Check for missing media. You can explicitly retire the stopped render.",
  );
}

async function recordObservedStop(
  runs: RunsService,
  context: Context,
  run: Run,
  task: ParkedTask,
  taskArn: string,
): Promise<void> {
  // Check records only positive shutdown proof. It does not retire, grant, or close storage.
  const saved = await runs.store.mutate(
    context,
    run.id,
    "render_original_stopped",
    async (db, current, tx) => {
      assertRenderRevision(run, current, RENDER_RECONCILIATION_REQUIRED);
      const exact = await parkedRenderTask({ db: tx, scoped: () => db }, context, current);
      if (
        !exact ||
        exact.scope.attemptId !== task.scope.attemptId ||
        exact.scope.inputChecksumSha256 !== task.scope.inputChecksumSha256 ||
        !(await transitionRenderTask(tx, task.scope, { type: "observe-stop", taskArn }))
      )
        throw new ConflictException("The original render changed");
      return {
        value: null,
        payload: { attemptId: task.scope.attemptId },
        stepId: task.scope.stageId,
      };
    },
  );
  await runs.events?.publish(saved.event);
}

/** Reopen only a recognized historical failure after the exact task is confirmed stopped. */
async function repairPreviewFailure(
  runs: RunsService,
  context: Context,
  run: Run,
  task: ParkedTask,
): Promise<void> {
  const taskArn = await stoppedArn(runs, task);
  const saved = await runs.store.mutate(
    context,
    run.id,
    "render_preview_recovered",
    async (_db, current, tx) => {
      assertRenderRevision(run, current, "LOCAL_RENDER_FAILED");
      const reason = await reopenLegacyRender(tx, current, task.scope, {
        taskArn,
        adoptAfterExpiry: task.adoptAfterExpiry,
        verifyBeforeReplacement: task.verifyBeforeReplacement,
        writesClosed: false,
      });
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
  allowPendingBackup = true,
): Promise<"valid" | "absent" | "invalid"> {
  try {
    return (await runs.artifacts.hasVerifiedRenderCompletion(
      referenceForWriter(
        task.scope,
        renderWriterForConfig(dispatchSchema.parse(task.launch).config),
      ),
      recoverStaged,
      allowPendingBackup,
    ))
      ? "valid"
      : "absent";
  } catch (error) {
    if (error instanceof ReceiptPublicationPending)
      throw new ConflictException(
        "The original render has a receipt write outstanding. Check original render to recover its saved receipt before replacing it.",
      );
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
  const original = task.adoptAfterExpiry && (await verifyOriginal(runs, task, true)) === "valid";
  if (
    renderHandoffEffect({ event: "retire", stopProven: true, verifiedOriginal: original }) !==
    "retire"
  )
    throw new ConflictException("The original render is complete. Check and adopt it instead.");
  const { stageId, attemptId } = renderTaskIdentity(task.scope);
  const reason = RENDER_SHUTDOWN_CONFIRMED;
  const result = await runs.store.mutate(
    context,
    run.id,
    "render_shutdown_confirmed",
    async (db, current, tx) => {
      assertRenderRevision(run, current, RENDER_RECONCILIATION_REQUIRED);
      const retired = await transitionRenderTask(tx, task.scope, {
        type: "retire",
        taskArn,
        adoptAfterExpiry: task.adoptAfterExpiry,
        verifyBeforeReplacement: task.verifyBeforeReplacement,
      });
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
    (!task.taskArn && !task.legacyWritesClosed) ||
    task.adoptAfterExpiry
  )
    throw new ConflictException("Only the exact confirmed stopped render can be replaced.");
  const adopt =
    task.verifyBeforeReplacement &&
    (await verifyOriginal(runs, task, true, task.legacyWritesClosed)) === "valid";
  if (
    !adopt &&
    !renderWriterForConfig(dispatchSchema.parse(task.launch).config) &&
    !task.legacyWritesClosed
  )
    throw new ConflictException(
      "The older renderer cannot be fenced. Record exact terminal and legacy-write disposition before authorizing a replacement.",
    );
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
    const taskArn = observedStoppedArn ?? task.taskArn;
    if (!taskArn && (adopt || !task.legacyWritesClosed))
      throw new ConflictException("The original task identity is missing");
    const decisionId = adopt ? undefined : randomUUID();
    const authorized = await transitionRenderTask(
      tx,
      task.scope,
      adopt
        ? {
            type: "adopt",
            taskArn: taskArn!,
            adoptAfterExpiry: task.adoptAfterExpiry,
            verifyBeforeReplacement: task.verifyBeforeReplacement,
            observedStop: !!observedStoppedArn,
          }
        : {
            type: "grant",
            taskArn,
            actorId: context.userId,
            decisionId: decisionId!,
            verifyBeforeReplacement: task.verifyBeforeReplacement,
          },
    );
    if (!authorized) throw new ConflictException("The stopped render changed");
    await saveResume(db, current, "ASSEMBLING", context.userId);
    return {
      value: null,
      payload: {
        ...(adopt
          ? { adoptedOriginal: task.scope.attemptId }
          : { replacementOf: task.scope.attemptId, decisionId: decisionId! }),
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
  const { taskArn, status } = await originalTaskStatus(runs, task);
  if (status === "stopped" || status === "failed") return taskArn;
  throw new ConflictException(
    status === "unknown"
      ? "The original ECS task has not been confirmed stopped. Obtain its exact terminal record for the recovery operator."
      : "The original ECS task has not been confirmed stopped.",
  );
}

async function originalTaskStatus(
  runs: RunsService,
  task: ParkedTask,
): Promise<{
  taskArn: string;
  status: Awaited<ReturnType<FargateRenderTransport["status"]>>;
}> {
  const { config, region } = dispatchSchema.parse(task.launch);
  const client = new ECSClient({ region, maxAttempts: 2 });
  try {
    const transport = new FargateRenderTransport(client);
    const taskArn = task.taskArn ?? (await discoverOriginalArn(runs, task, transport, config));
    return { taskArn, status: await transport.status(config, taskArn) };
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
  if (
    !(await transitionRenderTask(runs.store.db, task.scope, {
      type: "discover-arn",
      taskArn,
      resetCleanup: true,
    }))
  )
    throw new ConflictException("The original ECS task changed");
  return taskArn;
}
