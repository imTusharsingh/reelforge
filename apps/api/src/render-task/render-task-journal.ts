import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { AssemblyInterrupted } from "../modules/orchestration/video-run.handlers.js";
import type { RunsStore } from "../modules/runs/runs.store.js";
import {
  RENDER_RECONCILIATION_REQUIRED,
  RENDER_SHUTDOWN_CONFIRMED,
} from "../modules/runs/run-render-stage.js";
import { fargateConfig, fargateTaskArn } from "./fargate-render.js";
import type { Context, Run, Transaction } from "../modules/runs/runs.types.js";

import { renderTaskIdentity } from "./render-handoff.js";
export { renderTaskIdentity } from "./render-handoff.js";

export type RenderClaimScope = {
  workspaceId: string;
  runId: string;
  attemptId: string;
  stageId: string;
  inputChecksumSha256: string;
  replacement?: {
    original: RenderClaimScope;
    actorId: string;
    decisionId: string;
    verify: boolean;
    revision: number;
  };
};

type CleanupState = {
  stopRequestedAt: Date | null;
  reapedAt: Date | null;
  adoptAfterExpiry: boolean;
  verifyBeforeReplacement: boolean;
  reconciliationBlockedAt: Date | null;
  cleanupBlockedAt: Date | null;
  replacementAuthorizedActorId: string | null;
  replacementDecisionId: string | null;
};

export function priorRenderCleanup(
  tx: Transaction,
  workspaceId: string,
  runId: string,
  attemptId: string,
): Promise<CleanupState | null> {
  return tx.runRenderTask.findFirst({
    where: { attemptId, workspaceId, runId },
    select: {
      stopRequestedAt: true,
      reapedAt: true,
      adoptAfterExpiry: true,
      verifyBeforeReplacement: true,
      reconciliationBlockedAt: true,
      cleanupBlockedAt: true,
      replacementAuthorizedActorId: true,
      replacementDecisionId: true,
    },
  });
}

export const dispatchSchema = z.strictObject({
  region: z.string().regex(/^[a-z0-9-]+$/u),
  config: fargateConfig,
  admittedAt: z.iso.datetime(),
  taskArn: fargateTaskArn.optional(),
  // Older coordinators reject this strict plan rather than bypassing tracking.
  dispatchAuthorityVersion: z.literal(1).optional(),
});
export type RenderDispatch = z.infer<typeof dispatchSchema>;

export const claimSchema = z.strictObject({
  attemptId: z.uuid(),
  inputChecksumSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  consumed: z.boolean(),
  dispatch: dispatchSchema.optional(),
});
export const stageInput = z.object({ standaloneRender: claimSchema.optional() }).passthrough();

/** Older coordinators could commit a bare replacement UUID while spending the original grant. */
export async function retiredBeforeBareClaim(
  tx: Transaction,
  run: Run,
  stageId: string,
): Promise<z.infer<typeof claimSchema> | null> {
  const last = await tx.runRenderTask.findFirst({
    where: { workspaceId: run.workspaceId, runId: run.id, stageId },
    orderBy: [{ admittedAt: "desc" }, { attemptId: "desc" }],
  });
  if (!last?.reapedAt || last.adoptAfterExpiry || last.dispatchAuthorized === false) return null;
  const dispatch = dispatchSchema.parse(last.launch);
  return {
    attemptId: last.attemptId,
    inputChecksumSha256: last.inputChecksum,
    consumed: false,
    dispatch: { ...dispatch, ...(last.taskArn && { taskArn: fargateTaskArn.parse(last.taskArn) }) },
  };
}

export const launchReplayFailedMessages = [
  "The render task was rejected. Check the render configuration.",
  "The render did not complete in time. Check the existing task before retrying.",
] as const;

export const legacyRenderFailure = z.object({
  code: z.literal("LOCAL_RENDER_FAILED"),
  localRenderFailures: z.int().positive(),
  message: z.enum([
    "The expired render has no saved completion. Reconcile the original task before starting another render.",
    "The render task stopped without an output.",
    ...launchReplayFailedMessages,
  ]),
});

/** Only an owner checking this exact stopped automatic claim may look for its staged receipt. */
export async function parkedRenderTask(
  store: Pick<RunsStore, "scoped"> & { db: Pick<Transaction, "runRenderTask"> },
  context: Context,
  run: Pick<Run, "id" | "pauseReason" | "state">,
): Promise<ParkedRenderTask | null> {
  const legacy = run.pauseReason === "LOCAL_RENDER_FAILED";
  if (
    run.state !== "ASSEMBLING" ||
    (!legacy &&
      ![RENDER_RECONCILIATION_REQUIRED, RENDER_SHUTDOWN_CONFIRMED].includes(run.pauseReason ?? ""))
  )
    return null;
  const stage = await store.scoped(context).videoRunStep.findFirst({
    where: { runId: run.id, key: "ASSEMBLING", state: legacy ? "FAILED" : "RUNNING", attempt: 1 },
    select: { id: true, input: true, error: true, finishedAt: true },
  });
  if (legacy && (!stage?.finishedAt || !legacyRenderFailure.safeParse(stage.error).success))
    return null;
  const claim = stageInput.safeParse(stage?.input).data?.standaloneRender;
  if (!stage || !claim?.dispatch || claim.consumed) return null;
  const scope = {
    workspaceId: context.workspaceId,
    runId: run.id,
    stageId: stage.id,
    attemptId: claim.attemptId,
    inputChecksumSha256: claim.inputChecksumSha256,
  };
  return findParkedJournal(store.db, scope, claim.dispatch, legacy);
}

type ParkedRenderTask = {
  scope: RenderClaimScope;
  adoptAfterExpiry: boolean;
  verifyBeforeReplacement: boolean;
  taskArn: string | null;
  launch: unknown;
  reapedAt: Date | null;
  legacyWritesClosed: boolean;
};

async function findParkedJournal(
  db: Pick<Transaction, "runRenderTask">,
  scope: RenderClaimScope,
  dispatch: RenderDispatch,
  legacy: boolean,
): Promise<ParkedRenderTask | null> {
  const task = await db.runRenderTask.findFirst({
    where: {
      ...renderTaskIdentity(scope),
      stopRequestedAt: { not: null },
      ...(!legacy && {
        OR: [
          { reconciliationBlockedAt: { not: null } },
          { cleanupBlockedAt: { not: null } },
          { reapedAt: { not: null }, adoptAfterExpiry: false },
        ],
      }),
    },
    select: {
      adoptAfterExpiry: true,
      verifyBeforeReplacement: true,
      taskArn: true,
      launch: true,
      reapedAt: true,
      legacyWritesClosed: true,
    },
  });
  if (!task) return null;
  const { taskArn, ...admission } = dispatch;
  if (!isDeepStrictEqual(task.launch, admission) || (taskArn && task.taskArn !== taskArn))
    return null;
  return { scope, ...task };
}

export function sameRenderDispatch(
  current: RenderDispatch | undefined,
  expected: RenderDispatch,
): boolean {
  return isDeepStrictEqual(current, expected);
}

export function withJournalArn(
  { taskArn, ...dispatch }: RenderDispatch,
  row: { launch: unknown; taskArn: string | null },
): RenderDispatch {
  if (!isDeepStrictEqual(row.launch, dispatch) || (taskArn && taskArn !== row.taskArn))
    throw new AssemblyInterrupted(null);
  return { ...dispatch, ...(row.taskArn && { taskArn: fargateTaskArn.parse(row.taskArn) }) };
}

export async function assertLiveTask(
  db: Pick<Transaction, "runRenderTask">,
  scope: RenderClaimScope,
  adoption = false,
): Promise<{ launch: unknown; taskArn: string | null }> {
  const record = await db.runRenderTask.findFirst({
    where: {
      ...renderTaskIdentity(scope),
      OR: [
        { stopRequestedAt: null, reapedAt: null, reconciliationBlockedAt: null },
        ...(adoption ? [{ adoptAfterExpiry: true }] : []),
      ],
    },
    select: { launch: true, taskArn: true },
  });
  if (!record) throw new AssemblyInterrupted(15_000);
  return record;
}
