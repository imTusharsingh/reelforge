import {
  renderSpendAllowed,
  launchClaim,
  retireUnusedExpiredRender,
} from "./render-launch-guard.js";
export { assertRenderLaunchAuthorized, sendAuthorizedRenderLaunch } from "./render-launch-guard.js";
import { renderHandoffEffect } from "./render-handoff-policy.js";
import {
  dispatchSchema,
  priorRenderCleanup,
  retiredBeforeBareClaim,
  type RenderDispatch,
  type RenderClaimScope,
  assertLiveTask,
  withJournalArn,
} from "./render-task-journal.js";
export {
  dispatchSchema,
  parkedRenderTask,
  renderTaskIdentity,
  type RenderDispatch,
  type RenderClaimScope,
} from "./render-task-journal.js";
import { randomUUID } from "node:crypto";
import { LocalAssemblyFailure } from "../modules/composition/local-assembly-failure.js";
import { activeAssembly, currentClaim, writeClaim } from "./render-stage-claim.js";
export { currentClaim, hasAdmittedFargateRender } from "./render-stage-claim.js";
import { insertRenderAdmission, transitionRenderTask } from "./render-handoff.js";
import { z } from "zod";
import {
  AssemblyInterrupted,
  RenderReconciliationParked,
} from "../modules/orchestration/video-run.handlers.js";
import {
  preserveAssemblyBudgetHold,
  RENDER_RECONCILIATION_REQUIRED,
} from "../modules/runs/run-render-stage.js";
import type { RunsStore } from "../modules/runs/runs.store.js";
import {
  type Context,
  type Run,
  type Scoped,
  type Transaction,
} from "../modules/runs/runs.types.js";
import { fargateTaskArn, renderLaunchWindowMs, renderWriterForConfig } from "./fargate-render.js";
import { renderTaskChecksum, renderTaskSchema } from "./render-task.js";

type Task = z.infer<typeof renderTaskSchema>;
type TaskInputs = Omit<Task, "schemaVersion" | "workspaceId" | "runId" | "attemptId">;

type ReplacementCheck = {
  attemptId: string;
  decisionId: string;
  valid: boolean;
  closed: boolean;
  closingDecisionId?: string;
};

type ClaimedRender = {
  task: Task;
  scope: RenderClaimScope;
  fargateAdmitted: boolean;
  fargateParked: boolean;
};

/**
 * Inputs must be prepared from the supplied run snapshot. A stale preparer
 * cannot replace a claim created under a newer revision.
 */
export async function claimAssemblyRender(
  store: Pick<RunsStore, "mutate">,
  context: Context,
  snapshot: Pick<Run, "id" | "revision">,
  stageId: string,
  inputs: TaskInputs,
  checked?: ReplacementCheck | null,
): Promise<ClaimedRender> {
  const claimed = await store.mutate<ClaimedRender | null>(
    context,
    snapshot.id,
    "render_task_claimed",
    async (db, run, tx) => {
      if (run.revision !== snapshot.revision) throw new AssemblyInterrupted(0);
      const nextAttempt = randomUUID();
      const stage = await activeAssembly(db, run, stageId);
      const previous = stage.input.standaloneRender;
      if (previous?.consumed) throw new AssemblyInterrupted(null);
      if (previous && !previous.dispatch) {
        const retired = await retiredBeforeBareClaim(tx, run, stage.id);
        if (retired) {
          await writeClaim(db, stage, retired);
          return markRenderHold(db, run.id, stage.id);
        }
      }
      if (
        previous?.dispatch &&
        (await retireUnusedExpiredRender(tx, {
          workspaceId: context.workspaceId,
          runId: run.id,
          stageId,
          attemptId: previous.attemptId,
          inputChecksumSha256: previous.inputChecksumSha256,
        }))
      ) {
        const task = prepareTask(inputs, run, nextAttempt);
        const scope = taskScope(task, stageId);
        await writeScopeClaim(db, stage, scope);
        return {
          value: { task, scope, fargateAdmitted: true, fargateParked: false },
          payload: { neverDispatched: previous.attemptId },
          stepId: stage.id,
        };
      }
      const cleanup = previous?.dispatch
        ? await priorRenderCleanup(tx, context.workspaceId, run.id, previous.attemptId)
        : null;
      const parked = !!(cleanup?.reconciliationBlockedAt || cleanup?.cleanupBlockedAt);
      if (cleanup?.stopRequestedAt && !cleanup.reapedAt && !cleanup.adoptAfterExpiry) {
        if (parked) return markRenderHold(db, run.id, stage.id);
        throw new AssemblyInterrupted(15_000);
      }
      return selectClaimLocked(db, run, tx, stage, inputs, nextAttempt, cleanup, checked);
    },
  );
  if (!claimed.value) throw new RenderReconciliationParked(claimed.event);
  return claimed.value;
}

async function reuseRenderClaim(
  tx: Transaction,
  scope: RenderClaimScope | undefined,
  cleanup: Awaited<ReturnType<typeof priorRenderCleanup>>,
  matching: boolean,
  checked: ReplacementCheck | null | undefined,
): Promise<boolean | null> {
  if (!cleanup?.reapedAt || cleanup.adoptAfterExpiry)
    return !matching &&
      (cleanup?.stopRequestedAt || cleanup?.cleanupBlockedAt || cleanup?.reconciliationBlockedAt)
      ? null
      : matching;
  if (
    !matching ||
    !scope ||
    !cleanup.replacementAuthorizedActorId ||
    !cleanup.replacementDecisionId
  )
    return null;
  if (
    checked?.attemptId !== scope.attemptId ||
    checked.decisionId !== cleanup.replacementDecisionId
  )
    throw new AssemblyInterrupted(0);
  const decision = {
    actorId: cleanup.replacementAuthorizedActorId,
    decisionId: cleanup.replacementDecisionId,
  };
  const effect = renderHandoffEffect({
    event: "settle-owner-decision",
    adoptable: cleanup.verifyBeforeReplacement,
    verifiedOriginal: checked.valid,
    safeDisposition: checked.closed,
  });
  if (effect === "adopt") {
    if (
      !(await transitionRenderTask(tx, scope, {
        type: "consume-grant",
        ...decision,
        adopt: true,
        verifyBeforeReplacement: true,
      }))
    )
      throw new AssemblyInterrupted(0);
    return true;
  }
  if (
    effect !== "admit-successor" ||
    !(await transitionRenderTask(tx, scope, {
      type: "mark-closed",
      ...decision,
    }))
  )
    throw new AssemblyInterrupted(0);
  return false; // Launch admission consumes a replacement grant.
}

function writeScopeClaim(
  db: Scoped,
  stage: Awaited<ReturnType<typeof activeAssembly>>,
  { attemptId, inputChecksumSha256 }: RenderClaimScope,
): Promise<void> {
  return writeClaim(db, stage, { attemptId, inputChecksumSha256, consumed: false });
}

function taskScope(task: Task, stageId: string): RenderClaimScope {
  return {
    workspaceId: task.workspaceId,
    runId: task.runId,
    attemptId: task.attemptId,
    stageId,
    inputChecksumSha256: renderTaskChecksum(task),
  };
}

function prepareTask(inputs: TaskInputs, { workspaceId, id: runId }: Run, attemptId: string): Task {
  return renderTaskSchema.parse({ ...inputs, workspaceId, runId, attemptId, schemaVersion: 1 });
}

/**
 * Consume the claim in the same run transaction as artifact/state writes. The
 * callback must guard its current stage inputs before adopting the verified
 * staged media, and must only write through this transaction.
 */
export async function settleAssemblyRender<T>(
  store: Pick<RunsStore, "mutate">,
  context: Context,
  scope: RenderClaimScope,
  publish: (db: Scoped, current: Run) => Promise<T>,
): Promise<T> {
  if (context.workspaceId !== scope.workspaceId) throw new AssemblyInterrupted(null);
  const result = await store.mutate(
    context,
    scope.runId,
    "render_task_adopted",
    async (db, run, tx) => {
      const { stage, claim } = await currentClaim(db, run, scope);
      if (claim.dispatch) await assertLiveTask(tx, scope, true);
      const value = await publish(db, run);
      await writeClaim(db, stage, { ...claim, consumed: true });
      return { value, payload: {}, stepId: stage.id };
    },
  );
  return result.value;
}

/** Persist the complete immutable AWS request before a possible network dispatch. */
export async function admitFargateRender(
  store: Pick<RunsStore, "get" | "scoped" | "mutate" | "db">,
  context: Context,
  scope: RenderClaimScope,
  settings:
    | Pick<RenderDispatch, "region" | "config">
    | (() =>
        | Pick<RenderDispatch, "region" | "config">
        | Promise<Pick<RenderDispatch, "region" | "config">>),
): Promise<RenderDispatch> {
  if (context.workspaceId !== scope.workspaceId) throw new AssemblyInterrupted(null);
  if (!scope.replacement) {
    const run = await store.get(context, scope.runId);
    const { claim } = await currentClaim(store.scoped(context), run, scope);
    if (claim.dispatch) {
      return withJournalArn(claim.dispatch, await assertLiveTask(store.db, scope));
    }
  }
  // DescribeTaskDefinition or any other external verification finishes before taking the run lock.
  const prepared = dispatchSchema.parse({
    ...(typeof settings === "function" ? await settings() : settings),
    admittedAt: new Date().toISOString(),
    dispatchAuthorityVersion: 1,
  });
  const admission = await store.mutate(
    context,
    scope.runId,
    "render_task_launch_admitted",
    async (db, run, tx) => {
      const observed = await currentClaim(db, run, scope.replacement?.original ?? scope);
      if (!scope.replacement && observed.claim.dispatch) {
        const value = withJournalArn(observed.claim.dispatch, await assertLiveTask(tx, scope));
        return { value, payload: {}, stepId: observed.stage.id };
      }
      let spendAllowed: boolean;
      try {
        spendAllowed = await renderSpendAllowed(db, tx, run);
      } catch (error) {
        if (!(error instanceof LocalAssemblyFailure) || error.code !== "ASSEMBLY_BUDGET_OVERRUN")
          throw error;
        return preserveAssemblyBudgetHold(db, run.id, observed.stage.id, error.code);
      }
      if (
        renderHandoffEffect({
          event: "admit",
          verifiedWriter: !!renderWriterForConfig(prepared.config),
          spendAllowed,
        }) !== "admit"
      )
        throw spendAllowed
          ? new Error("Render writer is not verified for a new admission")
          : new AssemblyInterrupted(15_000);
      const { stage, claim } = await launchClaim(db, run, tx, scope);
      await insertRenderAdmission(tx, scope, prepared, renderLaunchWindowMs);
      await writeClaim(db, stage, { ...claim, dispatch: prepared });
      return { value: prepared, payload: {}, stepId: stage.id };
    },
  );
  if (admission.value === null) throw new RenderReconciliationParked(admission.event);
  return admission.value;
}

export async function attachFargateRender(
  store: Pick<RunsStore, "mutate" | "db">,
  context: Context,
  scope: RenderClaimScope,
  arn: string,
): Promise<void> {
  if (context.workspaceId !== scope.workspaceId) throw new AssemblyInterrupted(null);
  const taskArn = fargateTaskArn.parse(arn);
  // A pause or a newer claim can invalidate adoption but must not lose the task ARN.
  if (!(await transitionRenderTask(store.db, scope, { type: "attach-arn", taskArn })))
    throw new Error("Render launch identity changed");
  await store.mutate(context, scope.runId, "render_task_launched", async (db, run, tx) => {
    const { stage, claim } = await currentClaim(db, run, scope);
    await assertLiveTask(tx, scope);
    const dispatch = claim.dispatch;
    if (!dispatch || (dispatch.taskArn && dispatch.taskArn !== taskArn))
      throw new Error("Render launch identity changed");
    if (!dispatch.taskArn)
      await writeClaim(db, stage, { ...claim, dispatch: { ...dispatch, taskArn } });
    return { value: null, payload: {}, stepId: stage.id };
  });
}

/** Stop automatic probes while preserving adoption of the current immutable attempt. */
export async function parkFargateRender(
  store: Pick<RunsStore, "mutate">,
  context: Context,
  scope: RenderClaimScope,
  stoppedArn?: string,
): Promise<never> {
  if (context.workspaceId !== scope.workspaceId) throw new AssemblyInterrupted(null);
  const { event } = await store.mutate(
    context,
    scope.runId,
    "render_reconciliation_required",
    async (db, run, tx) => {
      const { stage } = await currentClaim(db, run, scope);
      if (
        !(await transitionRenderTask(tx, scope, {
          type: "park",
          ...(stoppedArn && { stoppedArn }),
        }))
      )
        throw new AssemblyInterrupted(120_000);
      return markRenderHold(db, run.id, stage.id);
    },
  );
  throw new RenderReconciliationParked(event);
}

async function markRenderHold(
  db: Scoped,
  id: string,
  stepId: string,
): Promise<{
  value: null;
  payload: { reason: string };
  eventType: string;
  stepId: string;
}> {
  await db.videoRun.updateMany({
    where: { id },
    data: { pauseReason: RENDER_RECONCILIATION_REQUIRED },
  });
  return {
    value: null,
    payload: { reason: RENDER_RECONCILIATION_REQUIRED },
    eventType: "render_reconciliation_required",
    stepId,
  };
}

async function selectClaimLocked(
  db: Scoped,
  run: Run,
  tx: Transaction,
  stage: Awaited<ReturnType<typeof activeAssembly>>,
  inputs: TaskInputs,
  nextAttempt: string,
  cleanup: Awaited<ReturnType<typeof priorRenderCleanup>>,
  checked: ReplacementCheck | null | undefined,
): Promise<{
  value: ClaimedRender | null;
  payload: {
    replay?: boolean;
    reason?: string;
    replacementOf?: string;
    decisionId?: string;
    closingDecisionId?: string;
  };
  stepId: string;
  eventType?: string;
}> {
  const previous = stage.input.standaloneRender;
  const task = prepareTask(inputs, run, previous?.attemptId ?? nextAttempt);
  const original = previous ? taskScope(task, stage.id) : undefined;
  const matching = !!original && previous?.inputChecksumSha256 === original.inputChecksumSha256;
  const reuse = await reuseRenderClaim(tx, original, cleanup, matching, checked);
  if (reuse === null) return markRenderHold(db, run.id, stage.id);
  if (!reuse) task.attemptId = nextAttempt;
  const scope = taskScope(task, stage.id);
  if (!reuse && original && cleanup?.replacementAuthorizedActorId && cleanup.replacementDecisionId)
    scope.replacement = {
      original,
      actorId: cleanup.replacementAuthorizedActorId,
      decisionId: cleanup.replacementDecisionId,
      verify: cleanup.verifyBeforeReplacement,
      revision: run.revision + 1,
    };
  if (!reuse && !scope.replacement) await writeScopeClaim(db, stage, scope);
  const fargateAdmitted = !!scope.replacement || (reuse && !!previous?.dispatch);
  return {
    value: {
      task,
      scope,
      fargateAdmitted,
      fargateParked: reuse && !!(cleanup?.reconciliationBlockedAt || cleanup?.cleanupBlockedAt),
    },
    payload: {
      replay: reuse,
      ...(scope.replacement &&
        checked?.closingDecisionId && {
          replacementOf: scope.replacement.original.attemptId,
          decisionId: scope.replacement.decisionId,
          closingDecisionId: checked.closingDecisionId,
        }),
    },
    stepId: stage.id,
  };
}
