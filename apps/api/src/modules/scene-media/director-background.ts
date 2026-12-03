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
const slowPollingAfterMs = 15 * 60_000;
const slowPollDelayMs = 60_000;

export class DirectorPending extends Error {
  public constructor(public readonly delay = directorPollDelayMs) {
    super();
  }
}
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
  if (outcome?.status === "terminal-without-output") {
    if (
      !(await observe({
        kind: "DIRECTOR_ENDED",
        data: json({
          dispatchKey: step.idempotencyKey,
          googleId: providerJobId,
          providerStatus: outcome.providerStatus,
          usage: outcome.usage,
        }),
      }))
    )
      throw new DirectorPending();
    throw new Error(submissionHold(step.id));
  }
  // A local deadline or transient read failure is not terminal provider evidence.
  const age = Date.now() - (step.startedAt ?? step.createdAt).getTime();
  throw new DirectorPending(age >= slowPollingAfterMs ? slowPollDelayMs : directorPollDelayMs);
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
  let cursor: string | undefined;
  for (;;) {
    const rows: Step[] = await access.runs.store.db.videoRunStep.findMany({
      where: {
        workspaceId: context.workspaceId,
        key: directorStepKey,
        state: "WAITING_EXTERNAL",
        providerJobId: { not: null },
        ...(cursor && { id: { gt: cursor } }),
        textEvidence: {
          some: { kind: "DIRECTOR_ACCEPTED" },
          none: { kind: { in: ["SUCCEEDED", "DIRECTOR_ENDED"] } },
        },
        run: { OR: [{ state: { in: ["FAILED", "CANCELED"] } }, { pauseReason: { not: null } }] },
      },
      orderBy: { id: "asc" },
      take: 4,
    });
    if (!rows.length) return;
    await Promise.all(
      rows.map((step) =>
        collectDirectorBackground(access, ports, context, step).catch(() => undefined),
      ),
    );
    cursor = rows.at(-1)!.id;
  }
}
