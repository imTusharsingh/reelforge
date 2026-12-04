import type { Transaction } from "../modules/runs/runs.types.js";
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
} | null> {
  return tx.runRenderTask.findFirst({
    where: { attemptId, workspaceId, runId },
    select: {
      stopRequestedAt: true,
      reapedAt: true,
      adoptAfterExpiry: true,
      reconciliationBlockedAt: true,
      cleanupBlockedAt: true,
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
