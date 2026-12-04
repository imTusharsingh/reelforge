import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AssemblyInterrupted } from "../modules/orchestration/video-run.handlers.js";
import { RENDER_RECONCILIATION_REQUIRED } from "../modules/runs/run-render-stage.js";
import type { RunsStore } from "../modules/runs/runs.store.js";
import {
  json,
  type Context,
  type Run,
  type Scoped,
  type Transaction,
} from "../modules/runs/runs.types.js";
import { fargateConfig, fargateTaskArn, renderLaunchWindowMs } from "./fargate-render.js";
import { renderTaskChecksum, renderTaskSchema } from "./render-task.js";

type Task = z.infer<typeof renderTaskSchema>;
type TaskInputs = Omit<Task, "schemaVersion" | "workspaceId" | "runId" | "attemptId">;
export type RenderClaimScope = Pick<Task, "workspaceId" | "runId" | "attemptId"> & {
  stageId: string;
  inputChecksumSha256: string;
};

type ClaimedRender = { task: Task; scope: RenderClaimScope; fargateAdmitted: boolean };

export function renderTaskIdentity(scope: RenderClaimScope): {
  workspaceId: string;
  runId: string;
  stageId: string;
  attemptId: string;
  inputChecksum: string;
} {
  const { workspaceId, runId, stageId, attemptId, inputChecksumSha256: inputChecksum } = scope;
  return { workspaceId, runId, stageId, attemptId, inputChecksum };
}

export const dispatchSchema = z.strictObject({
  region: z.string().regex(/^[a-z0-9-]+$/u),
  config: fargateConfig,
  admittedAt: z.iso.datetime(),
  taskArn: fargateTaskArn.optional(),
});
export type RenderDispatch = z.infer<typeof dispatchSchema>;

const claimSchema = z.strictObject({
  attemptId: z.uuid(),
  inputChecksumSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  consumed: z.boolean(),
  dispatch: dispatchSchema.optional(),
});
const stageInput = z.object({ standaloneRender: claimSchema.optional() }).passthrough();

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
      const cleanup = previous?.dispatch
        ? await priorRenderCleanup(tx, context.workspaceId, run.id, previous.attemptId)
        : null;
      if (cleanup?.stopRequestedAt && !cleanup.reapedAt && !cleanup.adoptAfterExpiry) {
        if (cleanup.reconciliationBlockedAt) return markRenderHold(db, run.id, stage.id);
        throw new AssemblyInterrupted(15_000);
      }
      const task = renderTaskSchema.parse({
        ...inputs,
        workspaceId: context.workspaceId,
        runId: snapshot.id,
        schemaVersion: 1,
        attemptId: previous?.attemptId ?? nextAttempt,
      });
      const reuse =
        !(cleanup && cleanup.reapedAt && !cleanup.adoptAfterExpiry) &&
        previous?.inputChecksumSha256 === renderTaskChecksum(task);
      if (!reuse && cleanup?.reconciliationBlockedAt) return markRenderHold(db, run.id, stage.id);
      if (!reuse) task.attemptId = nextAttempt;
      const scope = {
        workspaceId: task.workspaceId,
        runId: task.runId,
        attemptId: task.attemptId,
        stageId,
        inputChecksumSha256: renderTaskChecksum(task),
      };
      if (!reuse)
        await writeClaim(db, stage, {
          attemptId: scope.attemptId,
          inputChecksumSha256: scope.inputChecksumSha256,
          consumed: false,
        });
      return {
        value: { task, scope, fargateAdmitted: reuse && !!previous?.dispatch },
        payload: { replay: reuse },
        stepId: stage.id,
      };
    },
  );
  if (!claimed.value) throw new AssemblyInterrupted(null);
  return claimed.value;
}

function priorRenderCleanup(
  tx: Transaction,
  workspaceId: string,
  runId: string,
  attemptId: string,
): Promise<{
  stopRequestedAt: Date | null;
  reapedAt: Date | null;
  adoptAfterExpiry: boolean;
  reconciliationBlockedAt: Date | null;
} | null> {
  return tx.runRenderTask.findFirst({
    where: { attemptId, workspaceId, runId },
    select: {
      stopRequestedAt: true,
      reapedAt: true,
      adoptAfterExpiry: true,
      reconciliationBlockedAt: true,
    },
  });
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
  settings: Pick<RenderDispatch, "region" | "config">,
): Promise<RenderDispatch> {
  if (context.workspaceId !== scope.workspaceId) throw new AssemblyInterrupted(null);
  const run = await store.get(context, scope.runId);
  const { claim } = await currentClaim(store.scoped(context), run, scope);
  if (claim.dispatch) {
    await assertLiveTask(store.db, scope);
    return claim.dispatch;
  }
  const admission = await store.mutate(
    context,
    scope.runId,
    "render_task_launch_admitted",
    async (db, run, tx) => {
      const { stage, claim } = await currentClaim(db, run, scope);
      const value =
        claim.dispatch ??
        dispatchSchema.parse({ ...settings, admittedAt: new Date().toISOString() });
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
): Promise<never> {
  if (context.workspaceId !== scope.workspaceId) throw new AssemblyInterrupted(null);
  await store.mutate(
    context,
    scope.runId,
    "render_reconciliation_required",
    async (db, run, tx) => {
      const { stage } = await currentClaim(db, run, scope);
      const now = new Date();
      const marked = await tx.runRenderTask.updateMany({
        where: {
          ...renderTaskIdentity(scope),
          reapedAt: null,
          OR: [{ stopRequestedAt: null }, { adoptAfterExpiry: true }],
        },
        data: { reconciliationBlockedAt: now, stopRequestedAt: now, adoptAfterExpiry: true },
      });
      if (!marked.count) throw new AssemblyInterrupted(120_000);
      return markRenderHold(db, run.id, stage.id);
    },
  );
  throw new AssemblyInterrupted(null);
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

/** Only an owner checking this exact stopped automatic claim may look for its staged receipt. */
export async function parkedRenderScope(
  store: Pick<RunsStore, "db" | "scoped">,
  context: Context,
  run: Pick<Run, "id" | "pauseReason" | "state">,
): Promise<RenderClaimScope | null> {
  if (run.state !== "ASSEMBLING" || run.pauseReason !== RENDER_RECONCILIATION_REQUIRED) return null;
  const stage = await store.scoped(context).videoRunStep.findFirst({
    where: { runId: run.id, key: "ASSEMBLING", state: "RUNNING", attempt: 1 },
    select: { id: true, input: true },
  });
  const claim = stageInput.safeParse(stage?.input).data?.standaloneRender;
  if (!stage || !claim?.dispatch || claim.consumed) return null;
  const scope = {
    workspaceId: context.workspaceId,
    runId: run.id,
    stageId: stage.id,
    attemptId: claim.attemptId,
    inputChecksumSha256: claim.inputChecksumSha256,
  };
  const task = await store.db.runRenderTask.findFirst({
    where: {
      ...renderTaskIdentity(scope),
      adoptAfterExpiry: true,
      reconciliationBlockedAt: { not: null },
    },
    select: { attemptId: true },
  });
  return task ? scope : null;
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

async function currentClaim(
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
