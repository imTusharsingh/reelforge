import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { RunsStore } from "../modules/runs/runs.store.js";
import {
  RENDER_RECONCILIATION_REQUIRED,
  RENDER_SHUTDOWN_CONFIRMED,
} from "../modules/runs/run-render-stage.js";
import { fargateConfig, fargateTaskArn } from "./fargate-render.js";
import type { Context, Run, Transaction } from "../modules/runs/runs.types.js";
import type { RenderClaimScope } from "./run-render-claim.js";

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

export function priorRenderCleanup(
  tx: Transaction,
  workspaceId: string,
  runId: string,
  attemptId: string,
): Promise<{
  stopRequestedAt: Date | null;
  reapedAt: Date | null;
  adoptAfterExpiry: boolean;
  verifyBeforeReplacement: boolean;
  reconciliationBlockedAt: Date | null;
  cleanupBlockedAt: Date | null;
  replacementAuthorizedActorId: string | null;
} | null> {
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
    },
  });
}
/** Latch both clocks without giving a resumed verification a fresh cleanup budget. */
export function parkCurrentRenderJournal(
  tx: Transaction,
  scope: RenderClaimScope,
  stoppedArn?: string,
): Promise<number> {
  const { attemptId, workspaceId, runId, stageId, inputChecksum } = renderTaskIdentity(scope);
  return tx.$executeRaw`
    UPDATE run_render_tasks
    SET reconciliation_blocked_at = coalesce(reconciliation_blocked_at, statement_timestamp()),
        reaped_at = CASE WHEN task_arn = ${stoppedArn ?? null}::text THEN coalesce(reaped_at, statement_timestamp()) ELSE reaped_at END,
        stop_requested_at = coalesce(stop_requested_at, statement_timestamp()), adopt_after_expiry = true
    WHERE attempt_id = ${attemptId}::uuid AND workspace_id = ${workspaceId}::uuid
      AND run_id = ${runId}::uuid AND stage_id = ${stageId}::uuid AND input_checksum = ${inputChecksum}
      AND (${stoppedArn ?? null}::text IS NULL OR task_arn = ${stoppedArn ?? null}::text)
      AND (
        (reaped_at IS NULL AND (stop_requested_at IS NULL OR adopt_after_expiry))
        OR adopt_after_expiry
      )`;
}

export async function consumeRenderReplacement(
  tx: Transaction,
  scope: RenderClaimScope,
  actorId: string,
  verified: boolean,
  verifyBeforeReplacement: boolean,
): Promise<boolean> {
  const result = await tx.runRenderTask.updateMany({
    where: {
      ...renderTaskIdentity(scope),
      replacementAuthorizedActorId: actorId,
      verifyBeforeReplacement,
      reapedAt: { not: null },
      adoptAfterExpiry: false,
    },
    data: {
      replacementAuthorizedActorId: null,
      adoptAfterExpiry: verified,
      verifyBeforeReplacement: false,
    },
  });
  return result.count === 1;
}

export const dispatchSchema = z.strictObject({
  region: z.string().regex(/^[a-z0-9-]+$/u),
  config: fargateConfig,
  admittedAt: z.iso.datetime(),
  taskArn: fargateTaskArn.optional(),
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
  if (!last?.reapedAt || last.adoptAfterExpiry) return null;
  const dispatch = dispatchSchema.parse(last.launch);
  return {
    attemptId: last.attemptId,
    inputChecksumSha256: last.inputChecksum,
    consumed: false,
    dispatch: { ...dispatch, ...(last.taskArn && { taskArn: fargateTaskArn.parse(last.taskArn) }) },
  };
}

export const legacyRenderFailure = z.object({
  code: z.literal("LOCAL_RENDER_FAILED"),
  localRenderFailures: z.int().positive(),
  message: z.enum([
    "The expired render has no saved completion. Reconcile the original task before starting another render.",
    "The render task stopped without an output.",
  ]),
});

/** Only an owner checking this exact stopped automatic claim may look for its staged receipt. */
export async function parkedRenderTask(
  store: Pick<RunsStore, "scoped"> & { db: Pick<Transaction, "runRenderTask"> },
  context: Context,
  run: Pick<Run, "id" | "pauseReason" | "state">,
): Promise<{
  scope: RenderClaimScope;
  adoptAfterExpiry: boolean;
  verifyBeforeReplacement: boolean;
  taskArn: string | null;
  launch: unknown;
  reapedAt: Date | null;
} | null> {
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
  const task = await store.db.runRenderTask.findFirst({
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
    },
  });
  if (!task) return null;
  const { taskArn, ...admission } = claim.dispatch;
  if (!isDeepStrictEqual(task.launch, admission) || (taskArn && task.taskArn !== taskArn))
    return null;
  return { scope, ...task };
}
