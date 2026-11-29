import type { Run, Transaction } from "../runs/runs.types.js";

/** Active stages can be held without changing state. Queue delivery with the hold itself. */
export async function recordRunHold(
  tx: Transaction,
  before: Run,
  after: Pick<Run, "state" | "pauseReason">,
  sequence: number,
): Promise<void> {
  if (
    !after.pauseReason ||
    after.pauseReason === before.pauseReason ||
    (!["PLANNING", "SCRIPTING", "SHOT_PLANNING", "GENERATING", "ASSEMBLING", "CRITIC"].includes(
      after.state,
    ) &&
      !(after.state === "CANCELED" && after.pauseReason.startsWith("RECONCILE_REQUIRED"))) ||
    after.pauseReason === "CANCEL_REQUESTED"
  )
    return;
  await tx.notificationEvent.createMany({
    data: [
      {
        workspaceId: before.workspaceId,
        channelId: before.channelId,
        eventType: "VIDEO_RUN_APPROVAL_REQUESTED",
        sourceModule: "M17",
        sourceKey: `v8:hold:${before.id}:${sequence}`,
        correlationId: before.correlationId,
        subjectType: "VideoRun",
        subjectId: before.id,
        link: `/runs/${before.id}`,
        payload: { state: after.state, pauseReason: after.pauseReason, held: true },
        occurredAt: new Date(),
      },
    ],
    skipDuplicates: true,
  });
}
