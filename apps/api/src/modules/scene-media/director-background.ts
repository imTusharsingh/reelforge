import { InvalidCompletedText } from "@reelforge/ai-providers";
import { directorShotSchema } from "../script/director-shots.js";
import { submissionHold } from "../runs/run-outcomes.js";
import { json, type Context, type Step } from "../runs/runs.types.js";
import { deliverTextObservation } from "../usage-budget/text-attempt-delivery.js";
import {
  completedObservation,
  textFailureObservation,
  type PaidTextResult,
} from "../usage-budget/text-attempt-runtime.js";
import { attachedTextResult } from "../usage-budget/run-admission-state.js";
import { readTextAttempt } from "../usage-budget/text-attempt-store.js";
import type { MediaAccess } from "./media-access.js";
import type { MediaPorts } from "./media-ports.js";
import { savedPlanningSpec } from "./planning-text-dispatch.js";

export const directorPollDelayMs = 12_000;
const collectionWindowMs = 15 * 60_000;

export class DirectorPending extends Error {}
const directorStepKey = "media:text:director";

/** Never submits. A restart reads the job ID from the same arm's durable journal. */
export async function collectDirectorBackground(
  access: MediaAccess,
  ports: Pick<MediaPorts, "forAdmittedStep">,
  context: Context,
  step: Step,
): Promise<PaidTextResult | null> {
  if (step.key !== directorStepKey || !step.providerJobId || step.state !== "WAITING_EXTERNAL")
    return null;
  const evidence = await readTextAttempt(access.runs.store.db, step);
  if (!evidence?.directorAccepted || !evidence.armNonce || evidence.phase !== "SENT") return null;
  const providerJobId = evidence.googleId;
  if (providerJobId !== step.providerJobId || evidence.directorEnded)
    throw new Error(submissionHold(step.id));
  const observe = (event: Parameters<typeof deliverTextObservation>[4]): Promise<boolean> =>
    deliverTextObservation(access, context, step, evidence.armNonce!, event);
  const schema = directorShotSchema(savedPlanningSpec(step).promptVersion.version);
  let outcome;
  try {
    const { text } = await ports.forAdmittedStep(context, step);
    outcome = await text.readBackground?.(providerJobId, step.idempotencyKey, (value) =>
      schema.parse(value),
    );
  } catch (error) {
    if (error instanceof InvalidCompletedText && error.providerJobId === providerJobId) {
      const observation = textFailureObservation(step, error);
      if (!observation || !(await observe(observation))) throw new DirectorPending();
      throw error;
    }
  }
  if (outcome?.status === "completed") {
    const { result } = outcome;
    if (result.providerJobId !== providerJobId || result.dispatchKey !== step.idempotencyKey)
      throw new Error("Director result does not match its provider receipt");
    if (!(await observe(completedObservation(step, result)))) throw new DirectorPending();
    return await readAttachedResult(access, context, step, providerJobId);
  }
  const timeout = Date.now() - (step.startedAt ?? step.createdAt).getTime() >= collectionWindowMs;
  if (outcome?.status === "terminal-without-output" || timeout) {
    const terminal = outcome?.status === "terminal-without-output" ? outcome : null;
    if (
      !(await observe({
        kind: "DIRECTOR_ENDED",
        data: json({
          dispatchKey: step.idempotencyKey,
          googleId: providerJobId,
          providerStatus: terminal?.providerStatus ?? "unavailable",
          ...(terminal && { usage: terminal.usage }),
        }),
      }))
    )
      throw new DirectorPending();
    throw new Error(submissionHold(step.id));
  }
  throw new DirectorPending();
}

async function readAttachedResult(
  access: MediaAccess,
  context: Context,
  step: Step,
  providerJobId: string,
): Promise<PaidTextResult> {
  const updated = await access.runs.store.scoped(context).videoRunStep.findFirstOrThrow({
    where: { id: step.id },
  });
  const attached = attachedTextResult(updated);
  if (updated.state !== "WAITING_EXTERNAL" || !attached || attached.providerJobId !== providerJobId)
    throw new DirectorPending();
  return { ...attached, dispatchKey: step.idempotencyKey };
}

/** Paid jobs can finish after cancellation; collect without restarting planning. */
export async function recoverDirectorBackground(
  access: MediaAccess,
  ports: Pick<MediaPorts, "forAdmittedStep">,
  context: Context,
): Promise<void> {
  const rows = await access.runs.store.db.videoRunStep.findMany({
    where: {
      workspaceId: context.workspaceId,
      key: directorStepKey,
      state: "WAITING_EXTERNAL",
      providerJobId: { not: null },
      textEvidence: { some: { kind: "DIRECTOR_ACCEPTED" }, none: { kind: "SUCCEEDED" } },
      run: { OR: [{ state: { in: ["FAILED", "CANCELED"] } }, { pauseReason: { not: null } }] },
    },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: 4,
  });
  await Promise.all(
    rows.map((step) =>
      collectDirectorBackground(access, ports, context, step).catch(() => undefined),
    ),
  );
}
