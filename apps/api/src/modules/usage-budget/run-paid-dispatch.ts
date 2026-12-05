import { AssemblyInterrupted } from "../orchestration/video-run.handlers.js";
import { artBudgetHold, type PlanningFloor } from "../orchestration/narration-budget-floor.js";
import { ConflictException } from "@nestjs/common";
import { AUDIO_KEYS, audioOwnerHold, failedAudio } from "../runs/run-audio.js";
import { submissionHold } from "../runs/run-outcomes.js";
import type { RunsStore } from "../runs/runs.store.js";
import type { Context, Step, Transaction } from "../runs/runs.types.js";
import {
  assertPinnedVideoRunLanguage,
  preparePinnedVideoRunLanguage,
} from "../composition/video-run-language.js";
import { assertCriticRevision } from "./critic-admission.js";
import { assertPaidRunLimits } from "./run-envelope.js";
import { DISPATCHING, readAdmission } from "./run-admission-state.js";

export class DispatchAdmissionError extends ConflictException {}

export async function markDispatching(
  store: RunsStore,
  context: Context,
  step: Step,
  assertLocked?: () => Promise<void>,
  floor?: PlanningFloor,
): Promise<void> {
  const prepared = await preparePinnedVideoRunLanguage(
    async () => (await store.get(context, step.runId)).inputSnapshot,
  );
  const result = await store.mutate(
    context,
    step.runId,
    "provider_dispatch",
    async (db, run, tx) => {
      assertPinnedVideoRunLanguage(run.inputSnapshot, prepared);
      const current = await db.videoRunStep.findFirstOrThrow({ where: { id: step.id } });
      if (
        ["CANCELED", "FAILED", "PAUSED_BUDGET", "NEEDS_HUMAN"].includes(run.state) ||
        ["OPERATOR_ABANDONED", "EMERGENCY_STOP", "CANCEL_REQUESTED"].some(
          (reason) => run.pauseReason === reason,
        ) ||
        current.state !== "RUNNING" ||
        current.idempotencyKey !== step.idempotencyKey ||
        run.pauseReason?.startsWith("RECONCILE_REQUIRED") ||
        (await audioOwnerHold(db, run))
      )
        throw new DispatchAdmissionError("Paid dispatch is closed");
      if (AUDIO_KEYS.includes(current.key) && (await failedAudio(db, run.id)))
        throw new DispatchAdmissionError("Required audio input failed");
      await assertCriticRevision(db, tx, run, current);
      const hold = await artBudgetHold(db, run, tx, floor);
      if (hold) return hold;
      await assertPaidRunLimits(db, run, current.costMinor ?? 0, current.id);
      const { reservation, evidence } = await readAdmission(tx, context, current);
      if (reservation?.status !== "RESERVED" || reservation.expiresAt.getTime() <= Date.now())
        throw new DispatchAdmissionError("Paid dispatch reservation is inactive");
      if (evidence !== "pending") throw new ConflictException(submissionHold(step.id));
      if (current.key.startsWith("media:text:"))
        throw new DispatchAdmissionError("Text dispatch requires its journal");
      await markPendingRequest(tx, step);
      if (assertLocked) await checkDispatchLock(assertLocked);
      return {
        value: null,
        payload: { idempotencyKey: step.idempotencyKey },
        stepId: step.id,
      };
    },
  );
  if (result.event.type === "budget_paused") throw new AssemblyInterrupted(null, result.event);
}

async function checkDispatchLock(check: () => Promise<void>): Promise<void> {
  try {
    await check();
  } catch (cause) {
    throw new DispatchAdmissionError("Reference ownership lost before dispatch", { cause });
  }
}

async function markPendingRequest(tx: Transaction, step: Step): Promise<void> {
  const marked = await tx.providerRequest.updateMany({
    where: { workspaceId: step.workspaceId, correlationId: step.id, errorCode: "PENDING" },
    data: {
      errorCode: DISPATCHING,
      responseMetadata: {
        dispatched: true,
        costKnown: false,
      },
    },
  });
  if (!marked.count) throw new ConflictException("Paid dispatch requires reconciliation");
}
