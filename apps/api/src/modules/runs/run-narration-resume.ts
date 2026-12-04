import { ConflictException, ForbiddenException } from "@nestjs/common";
import { MediaReceiptSchema, ShotSpecSchema } from "@reelforge/contracts";
import { z } from "zod";
import {
  hasSettledCharge,
  readAdmission,
  readAdmissions,
} from "../usage-budget/run-admission-state.js";
import {
  lockKeyPins,
  runProviderKeyPins,
  type ProviderKeyPins,
} from "../openai/provider-key-version.js";
import { pinnedBudget } from "../usage-budget/run-envelope.js";
import type { RunsBoundary } from "./runs.boundary.js";
import { activeSubmissionHold, PLANNING_MANIFEST_KEY } from "./run-outcomes.js";
import type { RunsService } from "./runs.service.js";
import {
  ArtifactSchema,
  json,
  type Context,
  type Run,
  type Scoped,
  type Step,
  type Transaction,
} from "./runs.types.js";
import { saveResume } from "./wake/wake-queue.js";

const failureCodes = ["NARRATION_TOO_SHORT", "NARRATION_TOO_LONG"];
const fullAudio = z.object({ spec: z.object({ fullAudio: z.literal(true) }) });
const audioReceipt = z.object({
  result: z.object({ receipt: MediaReceiptSchema, artifact: ArtifactSchema }),
});

function notReusable(): never {
  throw new ConflictException("This run can’t safely reuse its saved narration.");
}

export async function resumeSavedNarration(
  runs: RunsService,
  boundary: RunsBoundary,
  context: Context,
  id: string,
): Promise<void> {
  if (context.role !== "OWNER")
    throw new ForbiddenException("Workspace owner required to resume saved narration");
  const run = await runs.store.get(context, id);
  await boundary.assertNotStopped(context, run);
  if (
    run.state === "SHOT_PLANNING" &&
    !run.pauseReason &&
    (await narrationResumeAuthorized(runs.store.scoped(context), id))
  )
    return;
  const result = await runs.store.mutate(context, id, "transition", async (db, current, tx) => {
    if (
      run.revision !== current.revision ||
      current.state !== "FAILED" ||
      !failureCodes.includes(current.pauseReason ?? "")
    )
      return notReusable();
    await lockKeyPins(tx, context.workspaceId);
    await requireRetainedPins(tx, current);
    const { narration, envelope } = await verifySavedNarration(db, tx, context, current);
    await boundary.assertNotStopped(context, current);
    // This is only the estimate for never-started clips. The settled provider and usage ledgers
    // are retained. Preparation rebuilds the estimate and updates the same pending shot rows.
    if (envelope) {
      const removed = await db.budgetEnvelope.deleteMany({
        where: { id: envelope.id, reservedMinor: 0 },
      });
      if (removed.count !== 1) return notReusable();
    }
    await saveResume(db, current, "SHOT_PLANNING", context.userId);
    return {
      value: null,
      payload: json({
        from: "FAILED",
        to: "SHOT_PLANNING",
        reason: "REUSE_SAVED_NARRATION",
        narrationStepId: narration.id,
        hardCapMinor: pinnedBudget(current).hardCapMinor,
      }),
    };
  });
  await runs.events?.publish(result.event);
  await runs.enqueue(context, await runs.store.get(context, id));
}

async function requireRetainedPins(tx: Transaction, run: Run): Promise<void> {
  let pins: ProviderKeyPins | undefined;
  try {
    pins = runProviderKeyPins(run.inputSnapshot);
  } catch {
    return notReusable();
  }
  if (!pins) return; // Pre-upgrade runs have no version pins.
  const expected = [
    { providerId: "gemini", id: pins.gemini },
    ...(pins.xai ? [{ providerId: "xai", id: pins.xai }] : []),
  ];
  const retained = await tx.providerKeyVersion.count({
    where: { workspaceId: run.workspaceId, OR: expected },
  });
  if (retained !== expected.length) return notReusable();
}

async function verifySavedNarration(
  db: Scoped,
  tx: Transaction,
  context: Context,
  run: Run,
): Promise<{ narration: Step; envelope: { id: string } | null }> {
  if (await activeSubmissionHold(db, tx, run)) return notReusable();
  const [narration, storyboard, manifest, failure, envelope] = await Promise.all([
    db.videoRunStep.findFirst({
      where: { runId: run.id, key: "media:narration" },
      orderBy: { attempt: "desc" },
    }),
    db.videoRunStep.findFirst({
      where: { runId: run.id, key: "SHOT_PLANNING", state: "SUCCEEDED" },
    }),
    db.videoRunStep.findFirst({
      where: { runId: run.id, key: PLANNING_MANIFEST_KEY, state: "SUCCEEDED" },
    }),
    db.runEvent.findFirst({
      where: {
        runId: run.id,
        type: "transition",
        AND: [
          { payload: { path: ["from"], equals: "SHOT_PLANNING" } },
          { payload: { path: ["to"], equals: "FAILED" } },
          { payload: { path: ["reason"], equals: run.pauseReason! } },
        ],
      },
    }),
    db.budgetEnvelope.findFirst({ where: { runId: run.id } }),
  ]);
  if (!narration || !storyboard || !manifest || !failure || (envelope?.reservedMinor ?? 0) !== 0)
    return notReusable();
  await requireSettledAudio(tx, context, narration);
  if (
    await db.videoRunStep.count({
      where: {
        runId: run.id,
        OR: [
          { state: { in: ["RUNNING", "WAITING_EXTERNAL", "WAITING_APPROVAL"] } },
          { key: { startsWith: "media:keyframe:" } },
          { key: { in: ["media:music", "local:assembly", "ASSEMBLING", "CRITIC"] } },
        ],
      },
    })
  )
    return notReusable();
  await untouchedShots(db, tx, run);
  return { narration, envelope };
}

async function requireSettledAudio(
  tx: Transaction,
  context: Context,
  narration: Step,
): Promise<void> {
  const saved = audioReceipt.safeParse(narration.output).data?.result;
  if (
    narration.state !== "SUCCEEDED" ||
    !narration.providerJobId ||
    !fullAudio.safeParse(narration.input).success ||
    !saved ||
    saved.receipt.key !== "narration" ||
    saved.receipt.providerJobId !== narration.providerJobId ||
    saved.receipt.checksumSha256 !== saved.artifact.checksumSha256 ||
    saved.receipt.objectKey !== saved.artifact.objectKey ||
    saved.artifact.kind !== "narration" ||
    !hasSettledCharge(await readAdmission(tx, context, narration))
  )
    return notReusable();
  const expiry = saved.artifact.expiresAt;
  if (expiry) {
    const [clock] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    if (!clock || Date.parse(expiry) <= clock.now.getTime()) return notReusable();
  }
}

export async function narrationResumeAuthorized(db: Scoped, runId: string): Promise<boolean> {
  return !!(await db.runEvent.findFirst({
    where: {
      runId,
      type: "transition",
      payload: { path: ["reason"], equals: "REUSE_SAVED_NARRATION" },
    },
    select: { id: true },
  }));
}

export async function untouchedShots(db: Scoped, tx: Transaction, run: Run): Promise<Step[]> {
  const shots = await db.videoRunStep.findMany({
    where: { runId: run.id, key: { startsWith: "shot-" } },
  });
  const admissions = await readAdmissions(db, tx, run.workspaceId, shots);
  if (
    admissions.some(
      ({ step, evidence }) =>
        step.state !== "PENDING" ||
        step.attempt !== 1 ||
        step.providerId ||
        step.providerJobId ||
        step.startedAt ||
        step.finishedAt ||
        step.costMinor !== null ||
        step.error ||
        step.output ||
        evidence !== "never-dispatched" ||
        !ShotSpecSchema.safeParse(step.input).success,
    )
  )
    return notReusable();
  return shots;
}
