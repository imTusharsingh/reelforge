import { AssemblyInterrupted } from "../orchestration/video-run.handlers.js";
import type { Transaction } from "../runs/runs.types.js";

export async function lockBooks(
  tx: Transaction,
  scope: { workspaceId: string; channelId: string | null },
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${scope.workspaceId}::uuid FOR NO KEY UPDATE`;
  await tx.$queryRaw`
    SELECT id FROM usage_budgets WHERE workspace_id = ${scope.workspaceId}::uuid
       AND (channel_id IS NULL OR channel_id = ${scope.channelId}::uuid) ORDER BY id FOR UPDATE`;
}

/** The audit receipt and its projection intentionally survive separate commits.
 * Under the run lock, defer purchasing until the receipt has been folded. */
export async function requireFoldedArtCharges(
  tx: Transaction,
  run: { workspaceId: string; id: string },
): Promise<void> {
  const pending = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT e.id FROM video_run_steps s
    JOIN text_attempt_evidence e ON e.workspace_id = s.workspace_id AND e.attempt_id = s.id
    LEFT JOIN text_attempt_projections p ON p.workspace_id = s.workspace_id AND p.attempt_id = s.id
    WHERE s.workspace_id = ${run.workspaceId}::uuid AND s.run_id = ${run.id}::uuid
      AND e.kind = 'RECOVERED_RECEIPT' AND e.data ? 'actualMinor'
      AND e.sequence > coalesce(p.applied_sequence, 0)
    LIMIT 1
  `;
  if (pending.length) throw new AssemblyInterrupted(12_000);
}
