import { ConflictException, ForbiddenException } from "@nestjs/common";
import { ProviderKeyUnavailable } from "../openai/provider-keys.js";
import {
  ProviderFailure,
  InvalidCompletedText,
  type BackgroundTextResult,
} from "@reelforge/ai-providers";
import { directorShotSchema } from "../script/director-shots.js";
import { submissionHold } from "../runs/run-outcomes.js";
import { json, type Context, type Step } from "../runs/runs.types.js";
import type { TextObservation } from "../usage-budget/text-attempt-delivery.js";
import { withDirectorCollection } from "../usage-budget/text-director-collection.js";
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
const maximumPollAgeMs = 30 * 60_000;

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
  manual = false,
): Promise<PaidTextResult | null> {
  if (
    step.key !== directorStepKey ||
    !step.providerJobId ||
    (step.state !== "WAITING_EXTERNAL" && !(manual && step.state === "RUNNING"))
  )
    return null;
  const evidence = await readTextAttempt(access.runs.store.db, step);
  if (!evidence?.directorAccepted || !evidence.armNonce || evidence.phase !== "SENT") return null;
  const providerJobId = evidence.googleId;
  if (
    providerJobId !== step.providerJobId ||
    (evidence.directorEnded && !(manual && evidence.directorEnded === "unavailable"))
  )
    throw new Error(submissionHold(step.id));
  return withDirectorCollection(
    access,
    context,
    step,
    evidence.armNonce,
    (observe, authorizeRead) =>
      readDirectorBackground(access, context, step, providerJobId, observe, async (parse) => {
        const { text } = await ports.forAdmittedStep(context, step);
        if (!text.readBackground) return undefined;
        await authorizeRead();
        return text.readBackground(providerJobId, step.idempotencyKey, parse);
      }),
  );
}

async function readDirectorBackground(
  access: MediaAccess,
  context: Context,
  step: Step,
  providerJobId: string,
  observe: (event: TextObservation) => Promise<boolean>,
  read: (parse: (value: unknown) => unknown) => Promise<BackgroundTextResult<unknown> | undefined>,
): Promise<PaidTextResult | null> {
  const schema = directorShotSchema(savedPlanningSpec(step).promptVersion.version);
  const hold = (status: string, usage?: Record<string, unknown>): Promise<never> =>
    holdDirector(observe, step, providerJobId, status, usage);
  let outcome;
  try {
    outcome = await read((value) => schema.parse(value));
  } catch (error) {
    if (error instanceof ConflictException) throw error;
    if (error instanceof InvalidCompletedText && error.providerJobId === providerJobId) {
      const observation = textFailureObservation(step, error);
      if (!observation || !(await observe(observation))) throw new DirectorPending();
      throw error;
    }
    if (
      error instanceof ProviderKeyUnavailable ||
      (error instanceof ProviderFailure &&
        (["INVALID_KEY", "NOT_CONFIGURED"].includes(error.kind) ||
          [401, 403, 404, 410].includes(error.http?.status ?? 0)))
    )
      return hold("unavailable");
  }
  if (outcome?.status === "completed") {
    const { result } = outcome;
    if (result.providerJobId !== providerJobId || result.dispatchKey !== step.idempotencyKey)
      throw new Error("Director result does not match its provider receipt");
    if (!(await observe(completedObservation(step, result)))) throw new DirectorPending();
    return await readAttachedResult(access, context, step, providerJobId);
  }
  if (outcome?.status === "terminal-without-output")
    return hold(outcome.providerStatus, outcome.usage);
  // A local deadline or transient read failure is not terminal provider evidence.
  const age = Date.now() - (step.startedAt ?? step.createdAt).getTime();
  if (age >= maximumPollAgeMs) return hold("unavailable");
  throw new DirectorPending(age >= slowPollingAfterMs ? slowPollDelayMs : directorPollDelayMs);
}

async function holdDirector(
  observe: (event: TextObservation) => Promise<boolean>,
  step: Step,
  googleId: string,
  providerStatus: string,
  usage?: Record<string, unknown>,
): Promise<never> {
  const saved = await observe({
    kind: providerStatus === "unavailable" ? "DIRECTOR_UNREADABLE" : "DIRECTOR_ENDED",
    data: json({
      dispatchKey: step.idempotencyKey,
      googleId,
      providerStatus,
      ...(usage && { usage }),
    }),
  });
  if (!saved) throw new DirectorPending();
  throw new Error(submissionHold(step.id));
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

/** One explicit read of the original ID after the automatic polling budget ends. */
export async function probeHeldDirector(
  access: MediaAccess,
  ports: MediaPorts,
  context: Context,
  runId: string,
  stepId: string,
): Promise<void> {
  if (context.role !== "OWNER") throw new ForbiddenException("Workspace owner required");
  const step = await access.runs.store.scoped(context).videoRunStep.findFirst({
    where: {
      id: stepId,
      runId,
      key: directorStepKey,
      state: "RUNNING",
      providerJobId: { not: null },
    },
  });
  if (!step || (await readTextAttempt(access.runs.store.db, step))?.directorEnded !== "unavailable")
    throw new ConflictException("Director is not awaiting a read-only probe");
  try {
    await collectDirectorBackground(access, ports, context, step, true);
  } catch (error) {
    if (
      !(error instanceof DirectorPending) &&
      !(error instanceof Error && error.message === submissionHold(step.id))
    )
      throw error;
  }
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
          none: { kind: { in: ["SUCCEEDED", "DIRECTOR_ENDED", "DIRECTOR_UNREADABLE"] } },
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
