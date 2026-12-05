import { PENDING_RENDER_RECEIPT_HOLD_PREFIX } from "../runs/run-render-stage.js";
import {
  lockVideoJob,
  mergeVideoEvidence,
  sameVideoClip,
  winsVideoPrice,
} from "./video-job-evidence.js";
import {
  hasPublishedVideo,
  hasVideoDelivery,
  terminalVideo,
  terminalVideoWhere,
} from "./run-video-terminal.js";
import { ConflictException } from "@nestjs/common";
import { MediaReceiptSchema } from "@reelforge/contracts";
import { z } from "zod";
import type { ShotBillingFailure, VideoReceipt } from "../orchestration/video-run.handlers.js";
import { transitionLocked } from "../runs/runs.store.js";
import type { Context, Json, Run, Scoped, Step } from "../runs/runs.types.js";
import type { RunsStore } from "../runs/runs.store.js";
import { videoPricingSchema } from "../scene-media/media-prices.js";
import {
  pendingOutput,
  pendingShotMedia,
  pricedOutput,
  terminalBilledShot,
  requireReceiptAttempt,
} from "./run-shot-receipt.js";

export const PENDING_RECEIPT_CORRECTION = "PENDING_RECEIPT_CORRECTION";
const pendingRefusedBillWhere = {
  state: { in: ["SKIPPED", "FAILED"] as ("SKIPPED" | "FAILED")[] },
  OR: [
    { error: { path: ["code"], equals: "PROVIDER_REFUSED" } },
    { error: { path: ["code"], equals: "PROVIDER_FAILED" } },
  ],
  output: { path: ["pendingRefusalBill", "code"], equals: PENDING_RECEIPT_CORRECTION },
};
export const pendingCorrectionWhere = {
  OR: [
    {
      state: { in: ["SUCCEEDED", "WAITING_EXTERNAL"] as ("SUCCEEDED" | "WAITING_EXTERNAL")[] },
      error: { path: ["code"], equals: PENDING_RECEIPT_CORRECTION },
    },
    pendingRefusedBillWhere,
  ],
};

export async function shouldCheckShotBoundary(
  db: Scoped,
  run: Run,
  stepId: string,
): Promise<boolean> {
  return (
    run.state === "GENERATING" &&
    !run.pauseReason &&
    !(await db.videoRunStep.findFirst({
      where: { id: stepId, runId: run.id, OR: [pendingRefusedBillWhere, terminalVideoWhere] },
      select: { id: true },
    }))
  );
}

export function pendingCorrectionJobs(
  db: Scoped,
): Promise<{ id: string; runId: string; run: { revision: number } }[]> {
  return db.videoRunStep.findMany({
    where: { OR: [pendingCorrectionWhere, terminalVideoWhere], run: { state: { not: "FAILED" } } },
    select: { id: true, runId: true, run: { select: { revision: true } } },
  });
}

const receiptFields = MediaReceiptSchema.shape;
const pendingPrice = z
  .object({
    providerId: receiptFields.providerId,
    providerJobId: receiptFields.providerJobId.unwrap(),
    seconds: receiptFields.seconds,
    costMinor: receiptFields.costMinor,
    modelId: receiptFields.modelId,
    promptVersion: receiptFields.promptVersion,
    code: z.literal(PENDING_RECEIPT_CORRECTION),
    costBasis: z.enum(["BILLED", "RESERVATION"]),
    media: pendingOutput.shape.pendingMedia.optional(),
  })
  .strict();

export function pendingCorrection(
  step: Pick<Step, "key" | "state" | "output" | "error" | "providerId" | "providerJobId">,
): VideoReceipt | null {
  const marker = terminalBilledShot(step)
    ? z.object({ pendingRefusalBill: z.unknown().optional() }).parse(step.output ?? {})
        .pendingRefusalBill
    : step.error;
  if (
    !marker ||
    typeof marker !== "object" ||
    !("code" in marker) ||
    marker.code !== PENDING_RECEIPT_CORRECTION
  )
    return null;
  const price = pendingPrice.parse(marker);
  if (price.providerJobId !== step.providerJobId || price.providerId !== step.providerId)
    throw new ConflictException("Pending receipt does not match settled shot");
  return {
    ...price,
    providerDurationSeconds: price.media?.durationSeconds ?? null,
    media: price.media ?? null,
  };
}

function recordedPrice(step: Step): z.infer<typeof pricedOutput.shape.receipt> | undefined {
  return pricedOutput.safeParse(step.output).data?.receipt;
}

export function isReceiptCorrection(step: Step, receipt: VideoReceipt): boolean {
  const previous = pendingCorrection(step) ?? recordedPrice(step);
  return previous !== undefined && winsVideoPrice(previous, receipt);
}

export function needsReceiptMarker(step: Step, receipt: VideoReceipt): boolean {
  const pending = pendingCorrection(step);
  const existingClip = pending?.media ?? pendingShotMedia(step)?.pendingMedia ?? null;
  return (
    (!!receipt.media && !hasPublishedVideo(step) && !sameVideoClip(receipt.media, existingClip)) ||
    (receipt.costBasis === "BILLED" && winsVideoPrice(pending ?? recordedPrice(step), receipt))
  );
}

export function carryRefusalBill(step: Step): { output: Json } | Record<never, never> {
  const pending = pendingCorrection(step);
  if (!pending) return {};
  const output = z.record(z.string(), z.json()).parse(step.output ?? {});
  return { output: { ...output, pendingRefusalBill: receiptMarker(step, pending) } };
}

export function correctionHold(stepId: string): string {
  return `${PENDING_RENDER_RECEIPT_HOLD_PREFIX}${stepId})`;
}

function receiptMarker(step: Step, receipt: VideoReceipt): z.infer<typeof pendingPrice> {
  if (!step.providerId || !step.providerJobId)
    throw new ConflictException("Provider job claim changed");
  return pendingPrice.parse({
    code: PENDING_RECEIPT_CORRECTION,
    seconds: receipt.seconds,
    costMinor: receipt.costMinor,
    costBasis: receipt.costBasis,
    modelId: receipt.modelId,
    promptVersion: receipt.promptVersion,
    providerId: step.providerId,
    providerJobId: step.providerJobId,
    ...(receipt.media && { media: receipt.media }),
  });
}

/** Called with the job locked. Stage the bill and clip together before touching the budget. */
export async function stageVideoReceipt(
  db: Scoped,
  current: Step,
  observed: Step,
  receipt: VideoReceipt,
): Promise<Step> {
  requireReceiptAttempt(current, observed);
  const pending = pendingCorrection(current);
  const terminal = terminalVideo(current);
  const terminalReceipt =
    terminal?.providerJobId === current.providerJobId && terminal.billedMinor !== null
      ? {
          ...receipt,
          media: null,
          costBasis: "BILLED" as const,
          costMinor: terminal.billedMinor,
          seconds: terminal.billedSeconds ?? receipt.seconds,
        }
      : null;
  const received = mergeVideoEvidence(
    { receipt: terminalReceipt, terminal: terminal?.status },
    { receipt },
  ).receipt!;
  if (!needsReceiptMarker(current, received)) return current;
  const staged = pendingShotMedia(current);
  const previous =
    pending ??
    (staged && {
      ...staged.receipt,
      costBasis: staged.receipt.costBasis ?? ("BILLED" as const),
      media: staged.pendingMedia,
    });
  const merged = mergeVideoEvidence(
    { receipt: previous, delivered: hasVideoDelivery(current) },
    { receipt: received },
  ).receipt!;
  const marker = receiptMarker(current, merged);
  const fields = z.record(z.string(), z.json()).parse(current.output ?? {});
  const terms = z.object({ videoPricing: videoPricingSchema }).safeParse(observed.output).data;
  // Keep pinned admission terms if an older worker replaced the output.
  const data = terminalBilledShot(current)
    ? { output: { ...fields, pendingRefusalBill: marker } }
    : {
        error: marker,
        ...(fields.videoPricing === undefined &&
          terms && { output: { ...fields, videoPricing: terms.videoPricing } }),
      };
  await db.videoRunStep.updateMany({ where: { id: current.id }, data });
  return { ...current, ...data };
}

export async function persistPendingCorrection(
  store: RunsStore,
  context: Context,
  observed: Step,
  receipt: VideoReceipt,
): Promise<void> {
  if (receipt.costBasis !== "BILLED" && !receipt.media) return;
  await store.mutate(context, observed.runId, "receipt_observed", async (db, run, tx) => {
    const current = await lockVideoJob(tx, db, run, observed.id);
    const saved = await stageVideoReceipt(db, current, observed, receipt);
    return {
      value: null,
      payload:
        saved === current ? { replay: true } : { costMinor: pendingCorrection(saved)!.costMinor },
      stepId: current.id,
    };
  });
}

/** Hold the run without reacquiring the budget lock that may have timed out. */
export async function deferCorrection(
  db: Scoped,
  run: Run,
  step: Step,
  report: NonNullable<ShotBillingFailure["report"]>,
): Promise<{ value: null; payload: Json; stepId?: string; eventType?: string }> {
  if (report.providerId !== step.providerId || report.jobId !== step.providerJobId)
    throw new ConflictException("Provider job claim changed");
  await stageVideoReceipt(db, step, step, report.receipt);
  const hold = correctionHold(step.id);
  if (!terminalBilledShot(step) && run.state === "GENERATING" && !run.pauseReason)
    return transitionLocked(db, run, "PAUSED_BUDGET", hold);
  if (!terminalBilledShot(step) && !run.pauseReason)
    await db.videoRun.updateMany({ where: { id: run.id }, data: { pauseReason: hold } });
  return {
    value: null,
    eventType: "reconcile_required",
    stepId: step.id,
    payload: { reason: hold },
  };
}
