import { ownerReaskCode, supersededText } from "./text-reask.js";
import { textCallCents } from "../scene-media/media-prices.js";
import { assertPaidRunLimits, envelopeRoom } from "./run-envelope.js";
import { remainingSubmissionHold, submissionHold } from "../runs/run-outcomes.js";
import { ConflictException, ForbiddenException } from "@nestjs/common";
import type { RunsService } from "../runs/runs.service.js";
import {
  json,
  type Context,
  type Run,
  type Scoped,
  type Step,
  type Transaction,
} from "../runs/runs.types.js";
import { appendTextEvidence, lockTextAttempt, readTextAttempt } from "./text-attempt-store.js";
import { hasPendingTextOutcome } from "./text-attempt-delivery.js";
import { foldTextAttempt } from "./text-attempt-fold.js";

export async function canOwnerConfirmText(
  tx: Transaction,
  step: Step,
  context: Context,
  artifacts: RunsService["artifacts"],
): Promise<boolean> {
  const evidence = await readTextAttempt(tx, step);
  return (
    !!evidence &&
    evidence.positiveSent &&
    evidence.senderRetired &&
    evidence.phase === "SENT" &&
    (!evidence.directorAccepted ||
      (evidence.directorEnded !== null && evidence.directorEnded !== "unavailable")) &&
    !evidence.ownerConfirmed &&
    evidence.output === null &&
    evidence.armNonce !== null &&
    !(await hasPendingTextOutcome(tx, artifacts, context, step, evidence.armNonce))
  );
}

export async function confirmTextAttempt(
  runs: RunsService,
  context: Context,
  runId: string,
  stepId: string,
): Promise<void> {
  if (context.role !== "OWNER") throw new ForbiddenException("Workspace owner required");
  if (process.env.PAID_TEXT_V3_ENABLED !== "1")
    throw new ConflictException("Paid text reconciliation is disabled");
  const result = await runs.store
    .mutate(context, runId, "text_owner_confirmed", async (db, run, tx) => {
      if (
        !(await db.videoRunStep.findFirst({
          where: { id: stepId, runId: run.id, key: { startsWith: "media:text:" } },
          select: { id: true },
        }))
      )
        throw new ConflictException("Unknown text attempt");
      const step = await lockTextAttempt(tx, context.workspaceId, stepId);
      if (step.runId !== run.id) throw new ConflictException("Unknown text attempt");
      const replay = await tx.textAttemptEvidence.findFirst({
        where: { workspaceId: context.workspaceId, attemptId: step.id, kind: "OWNER_CONFIRMED" },
      });
      if (replay) throw new ConfirmationReplay();
      if (!(await canOwnerConfirmText(tx, step, context, runs.artifacts)))
        throw new ConflictException("Text attempt is not awaiting terminal confirmation");
      if (run.state !== "FAILED" && run.state !== "CANCELED")
        throw new ConflictException("Active text attempts require an explicit owner re-ask");
      await appendTextEvidence(tx, step, {
        kind: "OWNER_CONFIRMED",
        eventKey: "owner-confirmation",
        data: json({ dispatchKey: step.idempotencyKey, confirmedBy: context.userId }),
      });
      await foldTextAttempt(tx, context, step.id);
      return { value: null, payload: { confirmedBy: context.userId }, stepId };
    })
    .catch((error: unknown) => {
      if (error instanceof ConfirmationReplay) return null;
      throw error;
    });
  if (result) await runs.events?.publish(result.event);
}

export async function reaskTextAttempt(
  runs: RunsService,
  context: Context,
  runId: string,
  stepId: string,
): Promise<void> {
  if (context.role !== "OWNER") throw new ForbiddenException("Workspace owner required");
  if (process.env.PAID_TEXT_V3_ENABLED !== "1")
    throw new ConflictException("Paid text reconciliation is disabled");
  const result = await runs.store
    .mutate(context, runId, "text_reask_requested", async (db, run, tx) => {
      const step = await lockTextAttempt(tx, context.workspaceId, stepId);
      if (step.runId !== runId) throw new ConflictException("Unknown text attempt");
      if (supersededText(step)) throw new ConfirmationReplay();
      if (
        step.state !== "RUNNING" ||
        step.providerJobId !== null ||
        run.pauseReason !== submissionHold(step.id) ||
        !["PLANNING", "SCRIPTING", "SHOT_PLANNING", "CRITIC"].includes(run.state) ||
        !(await canOwnerConfirmText(tx, step, context, runs.artifacts))
      )
        throw new ConflictException("Text attempt is not awaiting an owner re-ask");
      if (
        await db.videoRunStep.findFirst({
          where: {
            runId,
            key: step.key,
            state: "SKIPPED",
            error: { path: ["code"], equals: ownerReaskCode },
          },
        })
      )
        throw new ConflictException("Owner re-ask limit reached");
      const { next, estimate } = await createTextReask(db, run, step);
      const pauseReason = await remainingSubmissionHold(db, tx, run, true);
      await db.videoRun.updateMany({ where: { id: runId }, data: { pauseReason } });
      return {
        value: null,
        stepId,
        payload: {
          requestedBy: context.userId,
          replacementStepId: next.id,
          estimateMinor: estimate,
        },
      };
    })
    .catch((error: unknown) => {
      if (error instanceof ConfirmationReplay) return null;
      throw error;
    });
  if (result) await runs.events?.publish(result.event);
  await runs.enqueue(context, await runs.store.get(context, runId));
}

async function createTextReask(
  db: Scoped,
  run: Run,
  step: Step,
): Promise<{ next: Step; estimate: number }> {
  const runId = run.id;
  const estimate = textCallCents();
  await assertPaidRunLimits(db, run, estimate);
  const budget = await db.budgetEnvelope.findFirst({ where: { runId } });
  if (budget && !envelopeRoom(budget, estimate)) throw new ConflictException("BUDGET_CAP");
  await db.videoRunStep.updateMany({
    where: { id: step.id },
    data: { state: "SKIPPED", finishedAt: new Date(), error: { code: ownerReaskCode } },
  });
  const attempt = step.attempt + 1;
  const next = await db.videoRunStep.create({
    data: {
      workspaceId: run.workspaceId,
      runId,
      key: step.key,
      attempt,
      state: "PENDING",
      providerId: step.providerId,
      idempotencyKey: `${runId}:${step.key}:${attempt}`,
      input: json(step.input),
      output: { reaskOf: step.id },
    },
  });
  return { next, estimate };
}

class ConfirmationReplay extends Error {}
