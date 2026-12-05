import { failedScriptValidation } from "../script/script-repair.js";
import type { Json, Run, Step, Transaction } from "../runs/runs.types.js";
import { deriveTextAttempt, type Evidence, type TextAttemptState } from "./text-attempt-store.js";

type Projection = Pick<
  TextAttemptState,
  "appliedSequence" | "grossMinor" | "netMinor" | "reservedMinor"
>;

export function archivedReceiptChanged(
  step: Step,
  next: TextAttemptState,
  previous: Projection,
  journal: readonly Evidence[],
): boolean {
  if (failedScriptValidation(step)) return next.netMinor !== previous.netMinor;
  return (
    step.state === "SUCCEEDED" &&
    next.phase === "SUCCEEDED" &&
    (previous.netMinor !== next.netMinor ||
      previous.grossMinor !== next.grossMinor ||
      (!!next.googleId && next.googleId !== step.providerJobId) ||
      (next.actualMinor !== null &&
        deriveTextAttempt(step.idempotencyKey, journal.slice(0, previous.appliedSequence))
          ?.actualMinor == null))
  );
}

export function foldPayload(
  stage: Run["state"],
  next: TextAttemptState,
  previous: Projection,
  receiptChanged: boolean,
  failStage: string | null,
  hold: string | null,
  invalidScript: boolean,
): Json {
  return {
    dispatchKey: next.dispatchKey,
    phase: next.phase,
    appliedSequence: next.appliedSequence,
    reservedDelta: next.reservedMinor - previous.reservedMinor,
    netDelta: next.netMinor - previous.netMinor,
    ...(receiptChanged && { manifestReceiptChanged: true }),
    ...(receiptChanged && invalidScript && { failedWriterCostChanged: true }),
    ...(hold && { reason: hold }),
    ...(failStage && { reason: failStage, from: stage, to: "FAILED" }),
  };
}

export async function publishFoldEvent(
  tx: Transaction,
  step: Step,
  run: Run,
  event: { type: string; payload: ReturnType<typeof foldPayload> },
): Promise<void> {
  await tx.runEvent.create({
    data: {
      workspaceId: run.workspaceId,
      runId: run.id,
      stepId: step.id,
      sequence: run.revision + 1,
      correlationId: run.correlationId,
      ...event,
    },
  });
}
