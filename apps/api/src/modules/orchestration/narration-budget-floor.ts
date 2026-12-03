import { ConflictException } from "@nestjs/common";
import type { ShotSpec } from "@reelforge/contracts";
import { runProviderModels } from "../openai/run-provider-models.js";
import type { RunsService } from "../runs/runs.service.js";
import { json, type Context, type Run, type Scoped, type Transaction } from "../runs/runs.types.js";
import { pinnedBudget, runEstimate } from "../usage-budget/run-envelope.js";
import { settledMediaSpend } from "../usage-budget/run-media-spend.js";
import { AssemblyInterrupted } from "./video-run.handlers.js";

export async function narrationBudgetFloor(
  runs: RunsService,
  context: Context,
  run: Run,
  shots: readonly ShotSpec[],
): Promise<void> {
  const db = runs.store.scoped(context);
  if (await hasNarrationOrEnvelope(db, run.id)) return;
  // Three seconds is the minimum request length. Even an optimistically fitted cut
  // cannot cost less than these clips, fixed overhead, and existing spend and holds.
  const minimum = shots.map((shot) => ({ ...shot, durationSeconds: 3 }));
  const result = await runs.store.mutate(
    context,
    run.id,
    "narration_budget_checked",
    async (scoped, current, tx) => {
      if (current.state !== "SHOT_PLANNING" || current.pauseReason)
        throw new AssemblyInterrupted(null);
      if (await hasNarrationOrEnvelope(scoped, current.id))
        return { value: null, payload: { replay: true } };
      return checkFloor(scoped, current, tx, minimum);
    },
  );
  await runs.events?.publish(result.event);
  if (result.event.type === "budget_paused") throw new AssemblyInterrupted(null);
}

async function hasNarrationOrEnvelope(db: Scoped, runId: string): Promise<boolean> {
  return !!(
    (await db.budgetEnvelope.findFirst({ where: { runId }, select: { id: true } })) ||
    (await db.videoRunStep.findFirst({
      where: { runId, key: "media:narration" },
      select: { id: true },
    }))
  );
}

async function checkFloor(
  db: Scoped,
  run: Run,
  tx: Transaction,
  minimum: readonly ShotSpec[],
): Promise<{ value: null; payload: ReturnType<typeof json>; eventType?: string }> {
  const { hardCapMinor } = pinnedBudget(run);
  const spentMinor = await settledMediaSpend(db, run.id, true, false);
  const reservedMinor = await heldTextCost(tx, run);
  try {
    const estimate = runEstimate(
      minimum,
      false,
      hardCapMinor,
      spentMinor + reservedMinor,
      runProviderModels(run.inputSnapshot),
    );
    return { value: null, payload: { minimumMinor: estimate.baseEstimateMinor, hardCapMinor } };
  } catch (error) {
    const detail = error instanceof ConflictException ? error.getResponse() : null;
    if (
      !detail ||
      typeof detail !== "object" ||
      !("code" in detail) ||
      detail.code !== "BUDGET_CAP"
    )
      throw error;
    return pausePlannedBudget(db, run.id, hardCapMinor, spentMinor, reservedMinor);
  }
}

export async function pausePlannedBudget(
  db: Scoped,
  runId: string,
  hardCapMinor: number,
  spentMinor: number,
  reservedMinor: number,
): Promise<{ value: null; payload: ReturnType<typeof json>; eventType: string }> {
  await db.videoRun.updateMany({ where: { id: runId }, data: { pauseReason: "BUDGET_CAP" } });
  return {
    value: null,
    payload: json({ reason: "BUDGET_CAP", hardCapMinor, spentMinor, reservedMinor }),
    eventType: "budget_paused",
  };
}

export async function heldTextCost(tx: Transaction, run: Run): Promise<number> {
  const holds = await tx.textAttemptProjection.aggregate({
    where: { workspaceId: run.workspaceId, attempt: { runId: run.id } },
    _sum: { reservedMinor: true },
  });
  return holds._sum.reservedMinor ?? 0;
}
