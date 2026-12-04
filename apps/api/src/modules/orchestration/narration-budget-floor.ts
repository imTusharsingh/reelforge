import { ConflictException } from "@nestjs/common";
import type { ArtBudgetPhase } from "../character/art-director.service.js";
import { referenceMediaPrefix } from "../runs/run-outcomes.js";
import type { ShotSpec } from "@reelforge/contracts";
import { reservationCents, type ProviderModels } from "@reelforge/ai-providers";
import { shortestExplainerCut } from "../composition/narration-timing.js";
import { maxProviderSeconds, minProviderSeconds } from "../composition/shot-narration-plan.js";
import { clipMoney, imageCallCents, textCallCents } from "../scene-media/media-prices.js";
import { runProviderModels } from "../openai/run-provider-models.js";
import type { RunsService } from "../runs/runs.service.js";
import { json, type Context, type Run, type Scoped, type Transaction } from "../runs/runs.types.js";
import { pinnedBudget, runEstimate, shotReceiptBufferMinor } from "../usage-budget/run-envelope.js";
import { settledMediaSpend } from "../usage-budget/run-media-spend.js";
import { requireFoldedArtCharges } from "../usage-budget/text-admission-lock.js";
import { needsPlanningTextDispatch } from "../usage-budget/text-reask.js";
import { AssemblyInterrupted } from "./video-run.handlers.js";

export type PlanningFloor = {
  shots: readonly ShotSpec[];
  canShorten: boolean;
  art: ArtBudgetPhase;
};

export type PlanningRun = Run & { planningFloor?: PlanningFloor };

export async function narrationBudgetFloor(
  runs: RunsService,
  context: Context,
  run: Run,
  shots: readonly ShotSpec[],
  canShorten: boolean,
  art?: ArtBudgetPhase,
): Promise<void> {
  const db = runs.store.scoped(context);
  if (run.state === "SHOT_PLANNING" && (await hasNarrationOrEnvelope(db, run.id))) return;
  const result = await runs.store.mutate(
    context,
    run.id,
    "narration_budget_checked",
    async (scoped, current, tx) => {
      if (
        current.state !== run.state ||
        !["SCRIPTING", "SHOT_PLANNING"].includes(current.state) ||
        current.pauseReason
      )
        throw new AssemblyInterrupted(null);
      if (current.state === "SHOT_PLANNING" && (await hasNarrationOrEnvelope(scoped, current.id)))
        return { value: null, payload: { replay: true } };
      return checkFloor(scoped, current, tx, shots, canShorten, art);
    },
  );
  await runs.events?.publish(result.event);
  if (result.event.type === "budget_paused") throw new AssemblyInterrupted(null);
}

/** Reprice the remaining cut inside the transaction authorizing this purchase. */
export async function artBudgetHold(
  db: Scoped,
  run: Run,
  tx: Transaction,
  floor: PlanningFloor | undefined,
): Promise<Awaited<ReturnType<typeof checkFloor>> | undefined> {
  if (!floor) return;
  if (run.pauseReason) throw new AssemblyInterrupted(null);
  const decision = await checkFloor(db, run, tx, floor.shots, floor.canShorten, floor.art);
  return decision.eventType ? decision : undefined;
}

type Split = { covered: number; durations: number[] };

function cheapestMinimumRequests(
  shots: readonly ShotSpec[],
  models: ProviderModels,
): { durationSeconds: number }[] {
  const planned = shots.reduce((total, shot) => total + shot.durationSeconds, 0);
  const shortest = Math.max(shortestExplainerCut(planned), shots.length * minProviderSeconds);
  const prices = Array.from({ length: maxProviderSeconds + 1 }, (_, durationSeconds) => {
    if (durationSeconds < minProviderSeconds) return 0;
    const quote = reservationCents(clipMoney({ durationSeconds }, false, models));
    return quote + shotReceiptBufferMinor(quote);
  });
  // Relax speech boundaries but keep whole-second provider requests and per-clip
  // rounding. A greedy split could charge too much for the supposedly cheapest cut.
  let splits = new Map<number, Split>([[0, { covered: 0, durations: [] }]]);
  for (let i = 0; i < shots.length; i++) {
    const next = new Map<number, Split>();
    for (const [total, split] of splits) {
      for (
        let seconds = minProviderSeconds;
        seconds <= maxProviderSeconds && total + seconds <= shortest;
        seconds++
      ) {
        const covered = split.covered + prices[seconds]!;
        if (covered < (next.get(total + seconds)?.covered ?? Infinity))
          next.set(total + seconds, { covered, durations: [...split.durations, seconds] });
      }
    }
    splits = next;
  }
  const minimum = splits.get(shortest);
  if (!minimum) throw new Error("Cannot price the shortest explainer cut");
  return minimum.durations.map((durationSeconds) => ({ durationSeconds }));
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
  shots: readonly ShotSpec[],
  canShorten: boolean,
  art?: ArtBudgetPhase,
): Promise<{ value: null; payload: ReturnType<typeof json>; eventType?: string }> {
  if (art) await requireFoldedArtCharges(tx, run);
  const { hardCapMinor } = pinnedBudget(run);
  const spentMinor = await settledMediaSpend(db, run.id, true, false);
  const reservedMinor = await heldTextCost(tx, run);
  const models = runProviderModels(run.inputSnapshot);
  const artAllowance = art ? await unstartedArtAllowance(db, run, art) : 0;
  // TTS submits the original storyboard; only the clip requests can be shortened at this point.
  const narrationSeconds = shots.reduce((total, shot) => total + shot.durationSeconds, 0);
  const minimum = canShorten ? cheapestMinimumRequests(shots, models) : shots;
  try {
    const estimate = runEstimate(
      minimum,
      false,
      hardCapMinor,
      spentMinor + reservedMinor + artAllowance,
      models,
      narrationSeconds,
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

async function unstartedArtAllowance(db: Scoped, run: Run, art: ArtBudgetPhase): Promise<number> {
  if (art.phase === "before-references") {
    // A committed receipt is already in planning spend. An in-flight image still needs
    // coverage here because pre-envelope media holds are not part of heldTextCost.
    const settled = await db.videoRunStep.findMany({
      where: {
        runId: run.id,
        key: { in: art.idempotencyKeys.map((key) => referenceMediaPrefix + key) },
        state: "SUCCEEDED",
      },
      distinct: ["key"],
      select: { key: true },
    });
    return (art.idempotencyKeys.length - settled.length) * imageCallCents();
  }
  const [text, style] = await Promise.all([
    db.videoRunStep.findFirst({
      where: { runId: run.id, key: "media:text:art-director" },
      orderBy: { attempt: "desc" },
    }),
    art.needsStyle
      ? db.videoRunStep.findFirst({
          where: {
            runId: run.id,
            key: { startsWith: `${referenceMediaPrefix}${run.channelId}:STYLE:` },
            state: "SUCCEEDED",
          },
          select: { id: true },
        })
      : null,
  ]);
  // A new dispatch has no reservation of its own yet; neither the original hold
  // of a re-ask nor the released receipt of an undispatched call can fund its replacement.
  const textMinor = needsPlanningTextDispatch(text) ? textCallCents() : 0;
  return textMinor + (art.needsStyle && !style ? imageCallCents() : 0);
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
