import { jobIdFromAdmission, readAdmissions } from "../usage-budget/run-admission-state.js";
import { isRenderStage } from "./run-render-stage.js";
import { z } from "zod";
import type { Run, Scoped, Step, Transaction } from "./runs.types.js";

export const AUDIO_KEYS = ["media:narration", "media:music"];

export function isAudioStage(state: Run["state"]): boolean {
  return state === "SHOT_PLANNING" || isRenderStage(state);
}

export async function acceptedAudio(db: Scoped, tx: Transaction, run: Run): Promise<Step[]> {
  const active = await db.videoRunStep.findMany({
    where: {
      runId: run.id,
      key: { in: AUDIO_KEYS },
      state: { in: ["WAITING_EXTERNAL", "RUNNING"] },
    },
  });
  const unattached = active.filter((step) => step.state === "RUNNING" && !step.providerJobId);
  const admissions = await readAdmissions(db, tx, run.workspaceId, unattached);
  return [
    ...active.filter((step) => step.state === "WAITING_EXTERNAL" && step.providerJobId),
    ...admissions.filter((admission) => jobIdFromAdmission(admission)).map(({ step }) => step),
  ];
}

export function failedAudio(db: Scoped, runId: string): Promise<Step | null> {
  return db.videoRunStep.findFirst({
    where: { runId, key: { in: AUDIO_KEYS }, state: "FAILED" },
    orderBy: { key: "asc" },
  });
}

export const audioOwnerReviewKey = "control:audio-owner-resume";
const audioHoldId = /^RECONCILE_REQUIRED: provider submission outcome unknown \(([0-9a-f-]+)\)$/i;

// The caller holds the run revision lock. The control step survives audio attachment,
// terminal settlement, and changes to the displayed pause reason (e.g. an emergency stop).
export async function setSubmissionHold(db: Scoped, run: Run, reason: string): Promise<void> {
  if (await isAudioSubmissionHold(db, run, reason)) {
    const identity = {
      workspaceId: run.workspaceId,
      runId: run.id,
      key: audioOwnerReviewKey,
      attempt: 1,
    };
    const pending = { state: "WAITING_APPROVAL" as const, input: { reason }, finishedAt: null };
    await db.videoRunStep.upsert({
      where: { workspaceId_runId_key_attempt: identity },
      create: { ...identity, idempotencyKey: `${run.id}:${audioOwnerReviewKey}`, ...pending },
      update: pending,
    });
  }
  await db.videoRun.updateMany({ where: { id: run.id }, data: { pauseReason: reason } });
}

async function isAudioSubmissionHold(
  db: Scoped,
  run: Run,
  reason: string | null,
): Promise<boolean> {
  if (!isAudioStage(run.state) || !reason) return false;
  const id = audioHoldId.exec(reason)?.[1];
  return (
    !!id &&
    z.uuid().safeParse(id).success &&
    !!(await db.videoRunStep.findFirst({
      where: { runId: run.id, id, key: { in: AUDIO_KEYS } },
      select: { id: true },
    }))
  );
}

export async function audioOwnerHold(db: Scoped, run: Run): Promise<string | null> {
  if (!isAudioStage(run.state)) return null;
  const marker = await db.videoRunStep.findFirst({
    where: { runId: run.id, key: audioOwnerReviewKey, state: "WAITING_APPROVAL" },
    select: { input: true },
  });
  if (marker) return z.object({ reason: z.string().min(1) }).parse(marker.input).reason;
  // Already-held runs from earlier workers have only the keyed pause reason.
  return (await isAudioSubmissionHold(db, run, run.pauseReason)) ? run.pauseReason : null;
}

export async function completeAudioOwnerResume(db: Scoped, runId: string): Promise<void> {
  await db.videoRunStep.updateMany({
    where: { runId, key: audioOwnerReviewKey, state: "WAITING_APPROVAL" },
    data: { state: "SUCCEEDED", finishedAt: new Date() },
  });
}
