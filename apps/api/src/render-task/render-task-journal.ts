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
): Promise<number> {
  const { attemptId, workspaceId, runId, stageId, inputChecksum } = renderTaskIdentity(scope);
  return tx.$executeRaw`
    UPDATE run_render_tasks
    SET reconciliation_blocked_at = coalesce(reconciliation_blocked_at, statement_timestamp()),
        stop_requested_at = coalesce(stop_requested_at, statement_timestamp()), adopt_after_expiry = true
    WHERE attempt_id = ${attemptId}::uuid AND workspace_id = ${workspaceId}::uuid
      AND run_id = ${runId}::uuid AND stage_id = ${stageId}::uuid AND input_checksum = ${inputChecksum}
      AND (
        (reaped_at IS NULL AND (stop_requested_at IS NULL OR adopt_after_expiry))
        OR (adopt_after_expiry AND reconciliation_blocked_at IS NOT NULL)
      )`;
}

export async function consumeRenderReplacement(
  tx: Transaction,
  scope: RenderClaimScope,
  actorId: string,
): Promise<boolean> {
  const result = await tx.runRenderTask.updateMany({
    where: {
      ...renderTaskIdentity(scope),
      replacementAuthorizedActorId: actorId,
      reapedAt: { not: null },
      adoptAfterExpiry: false,
    },
    data: { replacementAuthorizedActorId: null },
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

/** Only an owner checking this exact stopped automatic claim may look for its staged receipt. */
export async function parkedRenderTask(
  store: Pick<RunsStore, "db" | "scoped">,
  context: Context,
  run: Pick<Run, "id" | "pauseReason" | "state">,
): Promise<{
  scope: RenderClaimScope;
  adoptAfterExpiry: boolean;
  taskArn: string | null;
  launch: unknown;
  reapedAt: Date | null;
} | null> {
  if (
    run.state !== "ASSEMBLING" ||
    ![RENDER_RECONCILIATION_REQUIRED, RENDER_SHUTDOWN_CONFIRMED].includes(run.pauseReason ?? "")
  )
    return null;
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
      stopRequestedAt: { not: null },
      OR: [
        { reconciliationBlockedAt: { not: null } },
        { cleanupBlockedAt: { not: null } },
        { reapedAt: { not: null }, adoptAfterExpiry: false },
      ],
    },
    select: { adoptAfterExpiry: true, taskArn: true, launch: true, reapedAt: true },
  });
  return task ? { scope, ...task } : null;
}
