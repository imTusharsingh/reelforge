import { z } from "zod";
import type { MediaReceipt } from "@reelforge/contracts";
import { AssemblyInterrupted } from "../orchestration/video-run.handlers.js";
import type { RunsStore } from "../runs/runs.store.js";
import { json, type Context, type Run, type Scoped } from "../runs/runs.types.js";

const fitRecord = z.object({
  narrationFit: z.object({
    plannedSeconds: z.number(),
    cutSeconds: z.int().min(30).max(45),
    checksum: z.string(),
    adjustedRequests: z.boolean().default(false),
    clipFrames: z.array(z.int().positive()).min(1),
  }),
});

export async function saveNarrationFit(
  store: RunsStore,
  context: Context,
  run: Run,
  receipt: MediaReceipt,
  plannedSeconds: number,
  cut: { cutSeconds: number; clipFrames: number[] },
): Promise<void> {
  await store.mutate(context, run.id, "narration_fit", async (db, current) => {
    if (current.state !== "SHOT_PLANNING" || current.pauseReason)
      throw new AssemblyInterrupted(null);
    const stage = await db.videoRunStep.findFirstOrThrow({
      where: { runId: run.id, key: "SHOT_PLANNING", state: "SUCCEEDED" },
    });
    const saved = fitRecord.safeParse(stage.output).data?.narrationFit;
    const budget = await db.budgetEnvelope.findFirst({ where: { runId: run.id } });
    const fit = {
      ...cut,
      plannedSeconds,
      checksum: receipt.checksumSha256,
      adjustedRequests: !budget,
    };
    if (saved) {
      if (
        saved.plannedSeconds !== plannedSeconds ||
        saved.checksum !== fit.checksum ||
        saved.cutSeconds !== cut.cutSeconds ||
        JSON.stringify(saved.clipFrames) !== JSON.stringify(cut.clipFrames)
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
  if (
    fit.plannedSeconds !== plannedSeconds ||
    fit.cutSeconds - plannedSeconds > 5 ||
    plannedSeconds - fit.cutSeconds > 10 ||
    fit.clipFrames.length !== shots.length ||
    fit.clipFrames.reduce((sum, frames) => sum + frames, 0) !== fit.cutSeconds * 24 ||
    fit.clipFrames.some((frames, index) =>
      fit.adjustedRequests ? frames > 240 : frames / 24 > shots[index]!.durationSeconds,
    )
  )
    throw new Error("Saved narration cut doesn't match the pinned media");
}

export async function narrationRequests<T extends { durationSeconds: number }>(
  db: Scoped,
  runId: string,
  shots: readonly T[],
): Promise<readonly T[]> {
  const fit = await findFit(db, runId);
  if (!fit?.adjustedRequests) return shots;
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
): Promise<number[] | undefined> {
  const fit = await findFit(db, runId);
  if (!fit) return undefined;
  if (fit.checksum !== receipt.checksumSha256)
    throw new Error("Saved narration cut doesn't match the pinned audio");
  validateTimeline(fit, shots);
  let consumed = 0;
  return fit.clipFrames.map((frames, index) => {
    if (index === fit.clipFrames.length - 1) return fit.cutSeconds - consumed;
    const length = frames / 24;
    consumed += length;
    return length;
  });
}
