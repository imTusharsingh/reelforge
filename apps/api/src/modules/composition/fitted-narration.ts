import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { NarratorPaceSchema, type MediaReceipt } from "@reelforge/contracts";
import { AssemblyInterrupted } from "../orchestration/video-run.handlers.js";
import type { RunsStore } from "../runs/runs.store.js";
import { json, type Context, type Run, type Scoped } from "../runs/runs.types.js";

const shotFit = z.object({
  cutSeconds: z.int().min(30).max(45),
  clipFrames: z.array(z.int().positive()).min(1),
});
const paceFit = z.object({
  cutSeconds: z.number().min(30).max(45),
  pace: NarratorPaceSchema.unwrap(),
});
const narrationFit = z.union([shotFit, paceFit]);
export type NarrationFit = z.infer<typeof narrationFit>;

const fitRecord = z.object({
  narrationFit: z.intersection(
    z.object({
      plannedSeconds: z.number(),
      checksum: z.string(),
      adjustedRequests: z.boolean().default(false),
    }),
    narrationFit,
  ),
});

export async function saveNarrationFit(
  store: RunsStore,
  context: Context,
  run: Run,
  receipt: MediaReceipt,
  plannedSeconds: number,
  cut: NarrationFit,
): Promise<void> {
  await store.mutate(context, run.id, "narration_fit", async (db, current) => {
    if (current.state !== "SHOT_PLANNING" || current.pauseReason)
      throw new AssemblyInterrupted(null);
    const stage = await db.videoRunStep.findFirstOrThrow({
      where: { runId: run.id, key: "SHOT_PLANNING", state: "SUCCEEDED" },
    });
    const saved = fitRecord.safeParse(stage.output).data?.narrationFit;
    const fit = {
      ...cut,
      plannedSeconds,
      checksum: receipt.checksumSha256,
      adjustedRequests:
        "clipFrames" in cut && !(await db.budgetEnvelope.findFirst({ where: { runId: run.id } })),
    };
    if (saved) {
      if (
        saved.plannedSeconds !== plannedSeconds ||
        saved.checksum !== fit.checksum ||
        !isDeepStrictEqual(narrationFit.parse(saved), cut)
      )
        throw new AssemblyInterrupted(null);
      return { value: null, payload: { ...fit, replay: true } };
    }
    const output = z.record(z.string(), z.json()).parse(stage.output);
    await db.videoRunStep.update({
      where: { id: stage.id },
      data: { output: json({ ...output, narrationFit: fit }) },
    });
    return { value: null, payload: { plannedSeconds, cutSeconds: cut.cutSeconds } };
  });
}

type SavedFit = z.infer<typeof fitRecord>["narrationFit"];

async function findFit(db: Scoped, runId: string): Promise<SavedFit | undefined> {
  const row = await db.videoRunStep.findFirst({
    where: { runId, key: "SHOT_PLANNING", state: "SUCCEEDED" },
    select: { output: true },
  });
  return fitRecord.safeParse(row?.output).data?.narrationFit;
}

function validateTimeline(fit: SavedFit, shots: readonly { durationSeconds: number }[]): void {
  const plannedSeconds = shots.reduce((sum, shot) => sum + shot.durationSeconds, 0);
  const validCut =
    "pace" in fit
      ? fit.cutSeconds === plannedSeconds && !fit.adjustedRequests
      : fit.cutSeconds - plannedSeconds <= 5 &&
        plannedSeconds - fit.cutSeconds <= 10 &&
        fit.clipFrames.length === shots.length &&
        fit.clipFrames.reduce((sum, frames) => sum + frames, 0) === fit.cutSeconds * 24 &&
        fit.clipFrames.every((frames, index) =>
          fit.adjustedRequests ? frames <= 240 : frames / 24 <= shots[index]!.durationSeconds,
        );
  if (fit.plannedSeconds !== plannedSeconds || !validCut)
    throw new Error("Saved narration cut doesn't match the pinned media");
}

export async function narrationRequests<T extends { durationSeconds: number }>(
  db: Scoped,
  runId: string,
  shots: readonly T[],
): Promise<readonly T[]> {
  const fit = await findFit(db, runId);
  if (!fit?.adjustedRequests || !("clipFrames" in fit)) return shots;
  validateTimeline(fit, shots);
  return shots.map((shot, i) => ({
    ...shot,
    durationSeconds: Math.max(3, Math.ceil(fit.clipFrames[i]! / 24)),
  }));
}

export async function narrationDeliveryDuration(
  db: Scoped,
  runId: string,
  shots: readonly { durationSeconds: number }[],
): Promise<number> {
  const fit = await findFit(db, runId);
  if (!fit) return shots.reduce((sum, shot) => sum + shot.durationSeconds, 0);
  validateTimeline(fit, shots);
  return fit.cutSeconds;
}

export async function narrationCut(
  db: Scoped,
  runId: string,
  shots: readonly { durationSeconds: number }[],
  receipt: MediaReceipt,
): Promise<{ pace?: number; lengths?: number[] } | undefined> {
  const fit = await findFit(db, runId);
  if (!fit) return undefined;
  if (fit.checksum !== receipt.checksumSha256)
    throw new Error("Saved narration cut doesn't match the pinned audio");
  validateTimeline(fit, shots);
  if ("pace" in fit) return { pace: fit.pace };
  let consumed = 0;
  const lengths = fit.clipFrames.map((frames, index) => {
    if (index === fit.clipFrames.length - 1) return fit.cutSeconds - consumed;
    const length = frames / 24;
    consumed += length;
    return length;
  });
  return { lengths };
}
