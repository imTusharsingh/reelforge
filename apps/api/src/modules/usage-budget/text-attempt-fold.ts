import { recordActiveRunWake } from "../runs/wake/wake-queue.js";
import {
  archivedReceiptChanged,
  foldPayload,
  publishFoldEvent,
} from "./text-attempt-receipt-changed.js";
import {
  failedScriptValidation,
  isScriptRepair,
  scriptwriterKey,
} from "../script/script-repair.js";
import { recordRunHold } from "../notifications/run-hold-notification.js";
import { supersededText } from "./text-reask.js";
import { invalidateAssemblyManifests } from "../composition/assembly-receipts.js";
import { ConflictException } from "@nestjs/common";
import { Prisma } from "@reelforge/database";
import { json, type Context, type Run, type Step, type Transaction } from "../runs/runs.types.js";
import { deriveTextAttempt, type TextAttemptState } from "./text-attempt-store.js";
import { PLANNING_MANIFEST_KEY, remainingSubmissionHold } from "../runs/run-outcomes.js";
import { scopedTransaction } from "../runs/runs.transaction.js";
import { unresolvedLegacyCredits } from "./legacy-text-import-credits.js";
import { minorUnitExponent } from "./usage-budget.money.js";

type Reservation = Prisma.UsageReservationGetPayload<object>;
type Projection = Pick<
  TextAttemptState,
  "appliedSequence" | "reservedMinor" | "grossMinor" | "netMinor"
>;
const noPosting: Projection = { appliedSequence: 0, reservedMinor: 0, grossMinor: 0, netMinor: 0 };

function conflict(reason: string): never {
  throw new ConflictException(reason);
}

function terminal(state: TextAttemptState): boolean {
  return state.phase === "NOT_DISPATCHED" || state.phase === "REJECTED";
}

function booked(state: TextAttemptState): boolean {
  return state.phase === "SUCCEEDED" || state.phase === "OWNER_CONFIRMED";
}

async function validateCredits(
  tx: Transaction,
  step: Step,
  run: Run,
  state: TextAttemptState,
): Promise<void> {
  const rows = await tx.usageAdjustment.findMany({
    where: { workspaceId: step.workspaceId, textAttemptId: step.id },
    select: { id: true, channelId: true, currency: true, amountMinor: true, kind: true },
  });
  if (
    rows.length !== Object.keys(state.credits).length ||
    rows.some(
      (row) =>
        row.kind !== "CREDIT" ||
        row.channelId !== run.channelId ||
        row.currency !== state.currency ||
        !Object.hasOwn(state.credits, row.id) ||
        row.amountMinor !== BigInt(state.credits[row.id]!),
    )
  )
    conflict("Linked text credits do not match paid text attempt evidence");
}

function reservationUpdate(
  state: TextAttemptState,
  prior: Reservation,
): Prisma.UsageReservationUpdateManyMutationInput {
  if (booked(state) || (state.phase === "SENT" && state.actualMinor !== null))
    return {
      status: "COMMITTED",
      committedMinor: BigInt(state.netMinor),
      releasedAt: null,
      releaseReason: null,
      committedAt: prior.committedAt ?? new Date(),
    };
  if (terminal(state)) {
    // Keep a previously committed row and reverse its remaining net, not the original gross.
    if (prior.status === "COMMITTED") return { committedMinor: 0n };
    return {
      status: "RELEASED",
      committedMinor: null,
      releasedAt: prior.releasedAt ?? new Date(),
      releaseReason: state.rejectionCode ?? "NOT_DISPATCHED",
    };
  }
  if (prior.status === "COMMITTED" || prior.status === "RELEASED")
    return conflict("A closed text reservation cannot be reopened");
  return {
    status: "RESERVED",
    committedMinor: null,
    committedAt: null,
    releasedAt: null,
    releaseReason: null,
    expiresAt: new Date("9999-12-31T23:59:59.000Z"),
  };
}

function ledgerError(state: TextAttemptState): string | null {
  switch (state.phase) {
    case "NOT_DISPATCHED":
      return "NOT_DISPATCHED";
    case "REJECTED":
      return state.rejectionCode;
    case "SUCCEEDED":
      return state.usable ? null : "PROVIDER_INVALID_OUTPUT";
    case "OWNER_CONFIRMED":
      return "OWNER_CONFIRMED_TERMINAL_TEXT";
    default:
      return "TEXT_AWAITING_EVIDENCE";
  }
}

async function postLedger(
  tx: Transaction,
  step: Step,
  run: Run,
  state: TextAttemptState,
): Promise<void> {
  if (!state.reservationId) return;
  const reservation = await tx.usageReservation.findFirstOrThrow({
    where: { workspaceId: step.workspaceId, id: state.reservationId },
  });
  if (
    reservation.correlationId !== step.id ||
    reservation.channelId !== run.channelId ||
    reservation.idempotencyKey !== `m08:${state.dispatchKey}` ||
    reservation.currency !== state.currency ||
    reservation.amountMinor !== BigInt(state.estimateMinor)
  )
    conflict("Text arm does not match its usage reservation");
  await tx.usageReservation.updateMany({
    where: { workspaceId: step.workspaceId, id: reservation.id },
    data: reservationUpdate(state, reservation),
  });
  const actualMinor = terminal(state) ? 0 : state.actualMinor;
  const errorCode = ledgerError(state);
  const request = await tx.providerRequest.updateMany({
    where: { workspaceId: step.workspaceId, correlationId: step.id, channelId: run.channelId },
    data: {
      status: errorCode === null ? "SUCCEEDED" : "FAILED",
      errorCode,
      errorMessage: terminal(state) ? errorCode : null,
      actualCost:
        actualMinor === null
          ? null
          : new Prisma.Decimal(actualMinor).div(
              new Prisma.Decimal(10).pow(minorUnitExponent(state.currency)),
            ),
      usage: state.usage ? json(state.usage) : Prisma.DbNull,
      responseMetadata: json({
        dispatchKey: state.dispatchKey,
        providerJobId: state.googleId,
        costKnown: actualMinor !== null,
        costBasis: actualMinor === null ? "RESERVATION" : "BILLED",
        dispatched: state.positiveSent,
        grossMinor: state.grossMinor,
        netMinor: state.netMinor,
      }),
    },
  });
  if (request.count !== 1) conflict("Text arm does not match a provider request");
}

async function postStep(tx: Transaction, step: Step, state: TextAttemptState): Promise<void> {
  const where = { workspaceId: step.workspaceId, id: step.id };
  if (state.phase === "PREPARED") return;
  const projectOutcome = !supersededText(step);
  if (projectOutcome && state.phase === "SUCCEEDED" && state.usable) {
    // Once promoted the output may be an archived planning/caption receipt. Keep it and
    // the run's terminal state untouched; later receipt enrichment comes from the evidence.
    await tx.videoRunStep.updateMany({
      where,
      data:
        step.state === "SUCCEEDED" || failedScriptValidation(step)
          ? { costMinor: state.netMinor, ...(state.googleId && { providerJobId: state.googleId }) }
          : {
              state: "WAITING_EXTERNAL",
              output: json({
                output: state.output,
                providerJobId: state.googleId,
                dispatchKey: state.dispatchKey,
                usage: state.usage ?? {},
              }),
              costMinor: state.netMinor,
              providerJobId: state.googleId,
              error: Prisma.DbNull,
              finishedAt: null,
            },
    });
  } else if (projectOutcome && (booked(state) || terminal(state))) {
    const code = ledgerError(state);
    await tx.videoRunStep.updateMany({
      where,
      data: {
        state: state.phase === "NOT_DISPATCHED" ? "CANCELLED" : "FAILED",
        ...(state.phase === "NOT_DISPATCHED" && { output: { closedBy: "NOT_DISPATCHED" } }),
        costMinor: state.netMinor,
        providerJobId: state.googleId,
        error: {
          code: state.scriptValidation && step.key === scriptwriterKey ? "SCRIPT_VALIDATION" : code,
          ...(state.validationError && { message: state.validationError }),
          ...(state.rawOutputPreview !== null && { rawOutputPreview: state.rawOutputPreview }),
        },
        finishedAt: step.finishedAt ?? new Date(),
      },
    });
  } else
    await tx.videoRunStep.updateMany({
      where,
      data: {
        costMinor: state.reservedMinor + state.netMinor,
        ...(projectOutcome &&
          state.directorAccepted && {
            state: state.directorEnded ? "RUNNING" : "WAITING_EXTERNAL",
            providerJobId: state.googleId,
            output: json({ backgroundDirectorJobId: state.googleId }),
            ...(state.directorEnded && {
              error: { code: "DIRECTOR_BACKGROUND_ENDED", status: state.directorEnded },
            }),
          }),
      },
    });
}

async function postEnvelope(
  tx: Transaction,
  run: Run,
  previous: Projection,
  next: TextAttemptState,
): Promise<void> {
  const reserved = next.reservedMinor - previous.reservedMinor;
  const net = next.netMinor - previous.netMinor;
  if (reserved === 0 && net === 0) return;
  const budget = await tx.budgetEnvelope.findFirst({
    where: { workspaceId: run.workspaceId, runId: run.id },
  });
  if (!budget) return; // Initial planning can precede envelope creation.
  const spentMinor = budget.spentMinor + net;
  const reservedMinor = budget.reservedMinor + reserved;
  if (spentMinor < 0 || reservedMinor < 0)
    conflict("Text posting would underflow the run envelope");
  const overrun = (amount: number): number => Math.max(0, amount - next.estimateMinor);
  const overageMinor = Math.min(
    spentMinor,
    Math.max(
      0,
      budget.overageMinor + overrun(next.netMinor) - overrun(previous.netMinor),
      spentMinor + reservedMinor - budget.hardCapMinor,
    ),
  );
  const updated = await tx.budgetEnvelope.updateMany({
    where: { workspaceId: run.workspaceId, id: budget.id, revision: budget.revision },
    data: { spentMinor, reservedMinor, overageMinor, revision: { increment: 1 } },
  });
  if (updated.count !== 1) conflict("Text posting envelope changed");
}

function activeStageFailure(run: Run, step: Step, next: TextAttemptState): string | null {
  if (supersededText(step) || (next.preparedStage && next.preparedStage !== run.state)) return null;
  const ownsStage = step.key.startsWith("media:text:critic:")
    ? run.state === "CRITIC"
    : ["PLANNING", "SCRIPTING", "SHOT_PLANNING"].includes(run.state);
  if (!ownsStage) return null;
  if (next.phase === "NOT_DISPATCHED") return next.refusalReason;
  if (next.scriptValidation && step.key === scriptwriterKey)
    return isScriptRepair(step) ? "SCRIPT_VALIDATION" : null;
  if (
    next.phase === "REJECTED" ||
    next.phase === "OWNER_CONFIRMED" ||
    (next.phase === "SUCCEEDED" && !next.usable)
  )
    return ledgerError(next);
  return null;
}

async function closeFailedStage(
  tx: Transaction,
  run: Run,
  code: string,
  { validationError, rawOutputPreview }: TextAttemptState,
): Promise<void> {
  await tx.videoRunStep.updateMany({
    where: {
      workspaceId: run.workspaceId,
      runId: run.id,
      key: { in: run.state === "CRITIC" ? [run.state] : [run.state, PLANNING_MANIFEST_KEY] },
      state: "RUNNING",
    },
    data: {
      state: "FAILED",
      finishedAt: new Date(),
      error: {
        code,
        message: validationError ?? code,
        ...(rawOutputPreview !== null && { rawOutputPreview }),
      },
    },
  });
}

async function postEvent(
  tx: Transaction,
  context: Context,
  step: Step,
  run: Run,
  next: TextAttemptState,
  previous: Projection,
  receiptChanged: boolean,
): Promise<void> {
  const ownHold = `RECONCILE_REQUIRED: provider submission outcome unknown (${step.id})`;
  const unresolved = next.phase === "ARMED" || next.phase === "SENT";
  const active = !run.pauseReason && !["FAILED", "CANCELED"].includes(run.state);
  const pollingDirector =
    next.directorAccepted && (!next.directorEnded || next.phase === "SUCCEEDED");
  const shouldHold =
    active && unresolved && next.senderRetired && !pollingDirector && !supersededText(step);
  const settledOwnHold = (!unresolved || pollingDirector) && run.pauseReason === ownHold;
  const stageFailure = activeStageFailure(run, step, next);
  const pollingPause =
    settledOwnHold && pollingDirector
      ? await remainingSubmissionHold(scopedTransaction(tx, context), tx, run, true)
      : undefined;
  const canChangeReason = !run.pauseReason || settledOwnHold;
  const otherHold =
    stageFailure &&
    canChangeReason &&
    (await remainingSubmissionHold(scopedTransaction(tx, context), tx, run));
  const failStage = canChangeReason && !otherHold ? stageFailure : null;
  if (failStage) await closeFailedStage(tx, run, failStage, next);
  await tx.videoRun.updateMany({
    where: { workspaceId: run.workspaceId, id: run.id },
    data: {
      revision: { increment: 1 },
      ...(shouldHold && { pauseReason: ownHold }),
      ...(pollingPause !== undefined && { pauseReason: pollingPause }),

      ...(failStage && {
        state: "FAILED",
        pauseReason: failStage,
        ...(run.effectiveAutonomy === "L3" && { effectiveAutonomy: "L2" }),
      }),
    },
  });
  if (pollingPause === null && !failStage && process.env.RUN_QUEUE_BACKEND === "outbox")
    await wakeRecoveredDirector(tx, run);
  if (shouldHold)
    await recordRunHold(tx, run, { state: run.state, pauseReason: ownHold }, run.revision + 1);
  await publishFoldEvent(tx, step, run, {
    type: failStage ? "step_failed" : shouldHold ? "reconcile_required" : "text_attempt_folded",
    payload: foldPayload(
      run.state,
      next,
      previous,
      receiptChanged,
      failStage,
      shouldHold ? ownHold : null,
      !!failedScriptValidation(step),
    ),
  });
}

async function wakeRecoveredDirector(tx: Transaction, run: Run): Promise<void> {
  if (await tx.workspace.count({ where: { id: run.workspaceId, archivedAt: null } }))
    await recordActiveRunWake(tx, { ...run, pauseReason: null }, run.revision + 1);
}

/** Requires the run and attempt lock in tx. No I/O besides accounting writes in this tx. */
export async function foldTextAttempt(
  tx: Transaction,
  context: Context,
  stepId: string,
): Promise<TextAttemptState> {
  const step = await tx.videoRunStep.findFirstOrThrow({
    where: { workspaceId: context.workspaceId, id: stepId, key: { startsWith: "media:text:" } },
    include: { textEvidence: { orderBy: { sequence: "asc" } } },
  });
  const next = deriveTextAttempt(step.idempotencyKey, step.textEvidence);
  if (!next) return conflict("Text attempt has no durable evidence");
  const where = { workspaceId: context.workspaceId, attemptId: stepId };
  const previous =
    (await tx.textAttemptProjection.findUnique({
      where: { workspaceId_attemptId: where },
    })) ?? noPosting;
  if (previous.appliedSequence > next.appliedSequence)
    return conflict("Invalid text projection sequence");
  if (
    previous.appliedSequence === next.appliedSequence &&
    previous.reservedMinor === next.reservedMinor &&
    previous.grossMinor === next.grossMinor &&
    previous.netMinor === next.netMinor
  )
    return next;
  const run = await tx.videoRun.findFirstOrThrow({
    where: { workspaceId: context.workspaceId, id: step.runId },
  });
  if (
    next.phase === "REJECTED" &&
    previous.netMinor + previous.reservedMinor > next.netMinor &&
    (await unresolvedLegacyCredits(tx, step.workspaceId, false)).length
  )
    conflict("Resolve unattributed workspace credits before reversing a text booking");
  await validateCredits(tx, step, run, next);
  await postLedger(tx, step, run, next);
  await postEnvelope(tx, run, previous, next);
  await postStep(tx, step, next);
  const receiptChanged = archivedReceiptChanged(step, next, previous, step.textEvidence);
  if (receiptChanged) await invalidateAssemblyManifests(scopedTransaction(tx, context), run.id);
  await postEvent(tx, context, step, run, next, previous, receiptChanged);
  const { appliedSequence, reservedMinor, grossMinor, netMinor } = next;
  const data = { appliedSequence, reservedMinor, grossMinor, netMinor };
  await tx.textAttemptProjection.upsert({
    where: { workspaceId_attemptId: where },
    create: { ...where, ...data },
    update: data,
  });
  return next;
}
