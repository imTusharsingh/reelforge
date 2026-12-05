import {
  claimSchema,
  consumeRenderReplacement,
  dispatchSchema,
  parkCurrentRenderJournal,
  priorRenderCleanup,
  retiredBeforeBareClaim,
  renderTaskIdentity,
  stageInput,
  type RenderDispatch,
} from "./render-task-journal.js";
export {
  dispatchSchema,
  parkedRenderTask,
  renderTaskIdentity,
  type RenderDispatch,
} from "./render-task-journal.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  AssemblyInterrupted,
  RenderReconciliationParked,
} from "../modules/orchestration/video-run.handlers.js";
import { RENDER_RECONCILIATION_REQUIRED } from "../modules/runs/run-render-stage.js";
import type { RunsStore } from "../modules/runs/runs.store.js";
import {
  json,
  type Context,
  type Run,
  type Scoped,
  type Transaction,
} from "../modules/runs/runs.types.js";
import { fargateTaskArn, renderLaunchWindowMs } from "./fargate-render.js";
import { renderTaskChecksum, renderTaskSchema } from "./render-task.js";

type Task = z.infer<typeof renderTaskSchema>;
type TaskInputs = Omit<Task, "schemaVersion" | "workspaceId" | "runId" | "attemptId">;
export type RenderClaimScope = Pick<Task, "workspaceId" | "runId" | "attemptId"> & {
  stageId: string;
  inputChecksumSha256: string;
  replacement?: { original: RenderClaimScope; actorId: string; verify: boolean; revision: number };
};

type ClaimedRender = {
  task: Task;
  scope: RenderClaimScope;
  fargateAdmitted: boolean;
  fargateParked: boolean;
};

async function activeAssembly(
  db: Scoped,
  run: Run,
  stageId: string,
): Promise<{ id: string; input: z.infer<typeof stageInput> }> {
  if (run.state !== "ASSEMBLING" || run.pauseReason) throw new AssemblyInterrupted(null);
  const stage = await db.videoRunStep.findFirst({
    where: { id: stageId, runId: run.id, key: "ASSEMBLING", attempt: 1, state: "RUNNING" },
    select: { id: true, input: true },
  });
  if (!stage) throw new AssemblyInterrupted(null);
  return { ...stage, input: stageInput.parse(stage.input) };
}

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
  checked?: { attemptId: string; valid: boolean } | null,
): Promise<ClaimedRender> {
  const nextAttempt = randomUUID();
  const claimed = await store.mutate<ClaimedRender | null>(
    context,
    snapshot.id,
    "render_task_claimed",
    async (db, run, tx) => {
      if (run.revision !== snapshot.revision) throw new AssemblyInterrupted(0);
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
      const cleanup = previous?.dispatch
        ? await priorRenderCleanup(tx, context.workspaceId, run.id, previous.attemptId)
        : null;
      const parked = !!(cleanup?.reconciliationBlockedAt || cleanup?.cleanupBlockedAt);
      if (cleanup?.stopRequestedAt && !cleanup.reapedAt && !cleanup.adoptAfterExpiry) {
        if (parked) return markRenderHold(db, run.id, stage.id);
        throw new AssemblyInterrupted(15_000);
      }
      const task = prepareTask(inputs, run, previous?.attemptId ?? nextAttempt);
      const original = previous ? taskScope(task, stageId) : undefined;
      const matching = !!original && previous?.inputChecksumSha256 === original.inputChecksumSha256;
      const reuse = await reuseRenderClaim(tx, original, cleanup, matching, checked);
      if (reuse === null) return markRenderHold(db, run.id, stage.id);
      if (!reuse) task.attemptId = nextAttempt;
      const scope = taskScope(task, stageId);
      if (!reuse && original && cleanup?.replacementAuthorizedActorId)
        scope.replacement = {
          original,
          actorId: cleanup.replacementAuthorizedActorId,
          verify: cleanup.verifyBeforeReplacement,
          revision: run.revision + 1,
        };
      if (!reuse && !scope.replacement) await writeScopeClaim(db, stage, scope);
      const fargateAdmitted = !!scope.replacement || (reuse && !!previous?.dispatch);
      return {
        value: { task, scope, fargateAdmitted, fargateParked: reuse && parked },
        payload: { replay: reuse },
        stepId: stage.id,
      };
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
  checked: { attemptId: string; valid: boolean } | null | undefined,
): Promise<boolean | null> {
  if (!cleanup?.reapedAt || cleanup.adoptAfterExpiry)
    return !matching &&
      (cleanup?.stopRequestedAt || cleanup?.cleanupBlockedAt || cleanup?.reconciliationBlockedAt)
      ? null
      : matching;
  if (!matching || !scope || !cleanup.replacementAuthorizedActorId) return null;
  if (cleanup.verifyBeforeReplacement && checked?.attemptId !== scope.attemptId)
    throw new AssemblyInterrupted(0);
  const adopt = cleanup.verifyBeforeReplacement && checked?.valid === true;
  if (!adopt) return false; // Launch admission consumes a replacement grant.
  const consumed = await consumeRenderReplacement(
    tx,
    scope,
    cleanup.replacementAuthorizedActorId,
    adopt,
    cleanup.verifyBeforeReplacement,
  );
  if (!consumed) throw new AssemblyInterrupted(0);
  return adopt;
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
    | (() => Pick<RenderDispatch, "region" | "config">),
): Promise<RenderDispatch> {
  if (context.workspaceId !== scope.workspaceId) throw new AssemblyInterrupted(null);
  if (!scope.replacement) {
    const run = await store.get(context, scope.runId);
    const { claim } = await currentClaim(store.scoped(context), run, scope);
    if (claim.dispatch) {
      await assertLiveTask(store.db, scope);
      return claim.dispatch;
    }
  }
  const admission = await store.mutate(
    context,
    scope.runId,
    "render_task_launch_admitted",
    async (db, run, tx) => {
      const { stage, claim } = await launchClaim(db, run, tx, scope);
      const value =
        claim.dispatch ??
        dispatchSchema.parse({
          ...(typeof settings === "function" ? settings() : settings),
          admittedAt: new Date().toISOString(),
        });
      if (!claim.dispatch) {
        const admittedAt = new Date(value.admittedAt);
        await tx.runRenderTask.create({
          data: {
            attemptId: scope.attemptId,
            workspaceId: scope.workspaceId,
            runId: scope.runId,
            stageId: scope.stageId,
            inputChecksum: scope.inputChecksumSha256,
            admittedAt,
            launch: json(value),
            reapAfter: new Date(admittedAt.getTime() + renderLaunchWindowMs),
          },
        });
        await writeClaim(db, stage, { ...claim, dispatch: value });
      } else await assertLiveTask(tx, scope);
      return { value, payload: {}, stepId: stage.id };
    },
  );
  return admission.value;
}

async function launchClaim(
  db: Scoped,
  run: Run,
  tx: Transaction,
  scope: RenderClaimScope,
): ReturnType<typeof currentClaim> {
  const grant = scope.replacement;
  if (!grant) return currentClaim(db, run, scope);
  const { stage } = await currentClaim(db, run, grant.original);
  if (
    grant.revision !== run.revision ||
    !(await consumeRenderReplacement(tx, grant.original, grant.actorId, false, grant.verify))
  )
    throw new AssemblyInterrupted(0);
  return {
    stage,
    claim: {
      attemptId: scope.attemptId,
      inputChecksumSha256: scope.inputChecksumSha256,
      consumed: false,
    },
  };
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
  const saved = await store.db.runRenderTask.updateMany({
    where: {
      ...renderTaskIdentity(scope),
      OR: [{ taskArn: null }, { taskArn }],
    },
    data: { taskArn },
  });
  if (saved.count !== 1) throw new Error("Render launch identity changed");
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
      if (!(await parkCurrentRenderJournal(tx, scope, stoppedArn)))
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

export async function hasAdmittedFargateRender(db: Scoped, runId: string): Promise<boolean> {
  const stage = await db.videoRunStep.findFirst({
    where: { runId, key: "ASSEMBLING", state: "RUNNING", attempt: 1 },
    select: { input: true },
  });
  return !!stageInput.safeParse(stage?.input).data?.standaloneRender?.dispatch;
}

async function assertLiveTask(
  db: Pick<Transaction, "runRenderTask">,
  scope: RenderClaimScope,
  adoption = false,
): Promise<void> {
  const record = await db.runRenderTask.findFirst({
    where: {
      ...renderTaskIdentity(scope),
      OR: [
        { stopRequestedAt: null, reapedAt: null, reconciliationBlockedAt: null },
        ...(adoption ? [{ adoptAfterExpiry: true }] : []),
      ],
    },
    select: { attemptId: true },
  });
  if (!record) throw new AssemblyInterrupted(15_000);
}

export async function currentClaim(
  db: Scoped,
  run: Run,
  scope: RenderClaimScope,
): Promise<{
  stage: Awaited<ReturnType<typeof activeAssembly>>;
  claim: z.infer<typeof claimSchema>;
}> {
  const stage = await activeAssembly(db, run, scope.stageId);
  const claim = stage.input.standaloneRender;
  if (
    !claim ||
    claim.consumed ||
    claim.attemptId !== scope.attemptId ||
    claim.inputChecksumSha256 !== scope.inputChecksumSha256
  )
    throw new AssemblyInterrupted(null);
  return { stage, claim };
}

async function writeClaim(
  db: Scoped,
  stage: { id: string; input: z.infer<typeof stageInput> },
  claim: z.infer<typeof claimSchema>,
): Promise<void> {
  const updated = await db.videoRunStep.updateMany({
    where: { id: stage.id, state: "RUNNING" },
    data: { input: json({ ...stage.input, standaloneRender: claim }) },
  });
  if (updated.count !== 1) throw new AssemblyInterrupted(null);
}
