import {
  closeTextAdmissionForCancel,
  completeCancellationLocked,
  textCancellationRequested,
} from "../usage-budget/text-attempt-cancel.js";
import { audioOwnerHold, completeAudioOwnerResume, setSubmissionHold } from "./run-audio.js";
import { confirmTextAttempt } from "../usage-budget/text-attempt-owner.js";
import { terminalRenderFailure } from "./run-render-stage.js";
import {
  preserveRateLimitPause,
  rateLimitReason,
  retryRateLimitedShots,
} from "./run-rate-limit-retry.js";
import { rearmDeniedKeyframes } from "./run-keyframe-budget-recovery.js";
import { SAVED_CAPTION_PLAN_UNUSABLE } from "../usage-budget/run-caption-admission.js";
import { releaseSteps } from "./run-close-steps.js";
import { refusalRewrite } from "../orchestration/video-run.refusal.js";
import { writeDecisionLocked } from "../autonomy/run-decision.js";
import { ConflictException, ForbiddenException, Injectable } from "@nestjs/common";
import { createReshoot, replayedReshoot } from "./run-reshoot.js";
import { RunsService } from "./runs.service.js";
import { RunsBoundary } from "./runs.boundary.js";
import { json, type Context, type Run, type Scoped, type Transaction } from "./runs.types.js";
import {
  activeSubmissionHold,
  unresolvedSubmissionHold,
  mayRecordSubmissionHold,
  generationFailure,
  remainingSubmissionHold,
  submissionHold,
} from "./run-outcomes.js";
import {
  canRollback,
  hasSettledCharge,
  readAdmission,
} from "../usage-budget/run-admission-state.js";
import { closeReleasedMedia } from "../usage-budget/run-paid-admission.js";
import { openCritics } from "../usage-budget/critic-admission.js";
import { resumeSavedNarration } from "./run-narration-resume.js";
import { saveResume } from "./wake/wake-queue.js";

const resumableStoppedStages = [
  "PLANNING",
  "SCRIPTING",
  "SHOT_PLANNING",
  "GENERATING",
  "ASSEMBLING",
  "CRITIC",
  "AWAITING_APPROVAL",
];

@Injectable()
export class RunsControl {
  public constructor(
    private readonly runs: RunsService,
    private readonly boundary: RunsBoundary,
  ) {}
  public async approve(context: Context, id: string): Promise<void> {
    this.runs.editor(context);
    const run = await this.runs.store.get(context, id);
    await this.boundary.check(context, run);
    if (run.state === "AWAITING_APPROVAL") {
      const result = await this.runs.store.mutate(context, id, "approved", (db, current, tx) =>
        writeDecisionLocked(db, tx, current, context, "APPROVE", false),
      );
      await this.runs.events?.publish(result.event);
    } else {
      if (run.effectiveAutonomy !== "L1") throw new ConflictException("No stage approval required");
      const result = await this.runs.store.mutate(
        context,
        id,
        "stage_approved",
        async (db, current, tx) => {
          const hold = await activeSubmissionHold(db, tx, current);
          if (hold) throw new ConflictException("Stage approval is blocked during reconciliation");
          const changed = await db.videoRunStep.updateMany({
            where: { runId: id, key: run.state, state: "WAITING_APPROVAL" },
            data: { state: "SUCCEEDED" },
          });
          if (!changed.count) throw new ConflictException("No stage awaiting approval");
          return { value: null, payload: { stage: run.state } };
        },
      );
      await this.runs.events?.publish(result.event);
      await this.runs.enqueue(context, await this.runs.store.get(context, id));
    }
  }
  public async reedit(context: Context, id: string): Promise<void> {
    this.runs.editor(context);
    const run = await this.runs.store.get(context, id);
    await this.boundary.check(context, run);
    if (run.state !== "CRITIC") throw new ConflictException("Re-edit requires critic boundary");
    const result = await this.runs.store.mutate(
      context,
      id,
      "reedit_requested",
      async (db, current, tx) => {
        if (current.state !== "CRITIC") throw new ConflictException("Critic stage changed");
        await this.fenceCritics(context, db, tx, current);
        const key = `${id}:REEDIT:1`;
        if (await db.videoRunStep.findFirst({ where: { runId: id, key: "REEDIT" } }))
          throw new ConflictException("Only one full re-edit per run");
        await db.videoRunStep.create({
          data: {
            workspaceId: context.workspaceId,
            runId: id,
            key: "REEDIT",
            idempotencyKey: key,
            input: {},
          },
        });
        return { value: null, payload: { fullReedits: 1 } };
      },
    );
    await this.runs.events?.publish(result.event);
    await this.runs.enqueue(context, await this.runs.store.get(context, id));
  }
  private async fenceCritics(
    context: Context,
    db: Scoped,
    tx: Transaction,
    run: Run,
  ): Promise<void> {
    if (run.pauseReason === "EMERGENCY_STOP")
      throw new ConflictException("Resume the stopped run before editing");
    if (await activeSubmissionHold(db, tx, run))
      throw new ConflictException("Reconcile the unknown attempt before editing");
    if (run.pauseReason) throw new ConflictException("Resolve the run pause before editing");
    const critics = await openCritics(db, tx, run);
    if (critics.some((critic) => !canRollback(critic)))
      throw new ConflictException("Settle the prior critic before editing");
    if (critics.length)
      await releaseSteps(
        context.workspaceId,
        db,
        tx,
        run.id,
        critics.map(({ step }) => step),
        "CRITIC_SUPERSEDED",
      );
  }
  public async cancel(context: Context, id: string): Promise<boolean> {
    this.runs.editor(context);
    const result = await this.runs.store.mutate(context, id, "transition", async (db, run, tx) => {
      if (["PUBLISHED", "LEARNING", "FAILED", "CANCELED"].includes(run.state))
        throw new ConflictException("Run is terminal");
      if (await closeTextAdmissionForCancel(context, db, tx, run)) {
        await db.videoRun.updateMany({
          where: { id },
          data: { pauseReason: textCancellationRequested },
        });
        return { value: true, eventType: "cancel_requested", payload: { pending: true } };
      }
      await completeCancellationLocked(context, db, tx, run);
      return { value: false, payload: { from: run.state, to: "CANCELED" } };
    });
    await this.runs.events?.publish(result.event);
    return result.value;
  }
  public abandonTerminalText(context: Context, id: string, stepId: string): Promise<void> {
    return confirmTextAttempt(this.runs, context, id, stepId);
  }
  public async abandon(context: Context, id: string, stepId: string): Promise<void> {
    this.runs.editor(context);
    const result = await this.runs.store.mutate(
      context,
      id,
      "step_abandoned",
      async (db, run, tx) => {
        const step = await db.videoRunStep.findFirst({
          where: {
            id: stepId,
            runId: id,
            state: "RUNNING",
            providerJobId: null,
            OR: [{ key: { startsWith: "media:" } }, { key: { startsWith: "shot-" } }],
          },
        });
        if (!step) throw new ConflictException("Step has no unknown submission to abandon");
        if (step.key.startsWith("media:text:"))
          throw new ConflictException(
            "Reconcile the provider submission through text evidence before abandoning",
          );
        const admission = await readAdmission(tx, context, step);
        if (admission.evidence === "released-nondispatch") {
          await closeReleasedMedia(db, run, step);
          await this.updateAbandonHold(db, tx, run);
          return { value: null, payload: { reason: "PROVIDER_NOT_DISPATCHED" }, stepId };
        }
        if (!canRollback(admission)) {
          const reason = (await remainingSubmissionHold(db, tx, run)) ?? submissionHold(step.id);
          if (
            !run.pauseReason?.startsWith("RECONCILE_REQUIRED") &&
            (await mayRecordSubmissionHold(db, run))
          )
            await setSubmissionHold(db, run, reason);
          return { value: reason, payload: { reason }, stepId, eventType: "reconcile_required" };
        }
        if (
          !run.pauseReason?.startsWith("RECONCILE_REQUIRED") &&
          run.pauseReason !== "OPERATOR_ABANDONED"
        )
          throw new ConflictException("Run is not awaiting reconciliation");
        await releaseSteps(context.workspaceId, db, tx, id, [step], "OPERATOR_ABANDONED");
        await this.recreateAbandonedShot(context, db, run, step);
        await this.updateAbandonHold(db, tx, run);
        return { value: null, payload: { key: step.key }, stepId };
      },
    );
    await this.runs.events?.publish(result.event);
    if (result.value)
      throw new ConflictException("Reconcile the provider submission before abandoning");
  }
  private async recreateAbandonedShot(
    context: Context,
    db: Scoped,
    run: Run,
    step: import("./runs.types.js").Step,
  ): Promise<void> {
    if (run.state !== "CANCELED" && step.key.startsWith("shot-")) {
      const rewrite = refusalRewrite(step);
      await db.videoRunStep.create({
        data: {
          workspaceId: context.workspaceId,
          runId: run.id,
          key: step.key,
          attempt: step.attempt + 1,
          idempotencyKey: `${step.idempotencyKey}:retry:${step.attempt + 1}`,
          input: json(step.input),
          ...(rewrite && { output: { refusalRewrite: rewrite } }),
        },
      });
    }
  }
  private async updateAbandonHold(db: Scoped, tx: Transaction, run: Run): Promise<void> {
    if (run.pauseReason === "EMERGENCY_STOP" || run.pauseReason === textCancellationRequested)
      return;
    const terminal = await terminalRenderFailure(db, run);
    const hold =
      terminal?.code ??
      (await audioOwnerHold(db, run)) ??
      (await remainingSubmissionHold(db, tx, run));
    if (hold) await setSubmissionHold(db, run, hold);
    else
      await db.videoRun.updateMany({
        where: { id: run.id },
        data: { pauseReason: run.state === "CANCELED" ? null : "OPERATOR_ABANDONED" },
      });
  }

  public async resume(context: Context, id: string, reuseSavedNarration = false): Promise<void> {
    if (reuseSavedNarration) return resumeSavedNarration(this.runs, this.boundary, context, id);
    this.runs.editor(context);
    const run = await this.runs.store.get(context, id);
    await this.boundary.check(context, run);
    const result = await this.runs.store.mutate(context, id, "resumed", async (db, current, tx) => {
      if (current.revision !== run.revision) throw new ConflictException("Run changed");
      if (current.pauseReason === textCancellationRequested)
        throw new ConflictException("Cancellation is still pending");
      const audioHold = await audioOwnerHold(db, current);
      if (
        (audioHold ||
          current.pauseReason?.startsWith("RECONCILE_REQUIRED") ||
          current.pauseReason === "OPERATOR_ABANDONED") &&
        context.role !== "OWNER"
      )
        throw new ForbiddenException("Workspace owner required to resume reconciliation");
      await assertAssemblyResumable(db, current);
      const hold = await unresolvedSubmissionHold(db, tx, current);
      if (hold) {
        if (hold !== current.pauseReason && current.pauseReason !== "EMERGENCY_STOP")
          await setSubmissionHold(db, current, hold);
        return {
          value: false,
          payload: { reason: hold },
          eventType: "reconcile_required",
        };
      }
      await this.assertGenerationResumable(db, current);
      const state = resumeTarget(current);
      if (state === "GENERATING") {
        const { unresolvedStepIds } = await retryRateLimitedShots(db, tx, current);
        if (unresolvedStepIds.length) {
          await preserveRateLimitPause(db, current);
          return {
            value: false,
            payload: { reason: rateLimitReason, unresolvedStepIds },
            eventType: "resume_blocked",
          };
        }
      }
      if (current.state === "PAUSED_BUDGET") await rearmDeniedKeyframes(db, tx, current);
      if (audioHold) await completeAudioOwnerResume(db, id);
      await saveResume(db, current, state, context.userId);
      return {
        value: true,
        payload: { from: current.state, to: state, reason: null },
        eventType: current.pauseReason === "OPERATOR_ABANDONED" ? "resumed" : "transition",
      };
    });
    await this.runs.events?.publish(result.event);
    if (result.event.type === "resume_blocked")
      throw new ConflictException({
        code: rateLimitReason,
        message: "Retry requires proof that the rate-limited shot was not dispatched",
      });
    if (!result.value) throw new ConflictException("Reconcile the unknown attempt before resuming");
    await this.runs.enqueue(context, await this.runs.store.get(context, id));
  }
  public async reshoot(
    context: Context,
    id: string,
    ordinal: number,
    sourceStepId: string,
  ): Promise<string | null> {
    this.runs.editor(context);
    const run = await this.runs.store.get(context, id);
    await this.boundary.check(context, run);
    const result = await this.runs.store.mutate(
      context,
      id,
      "reshoot_requested",
      async (db, current, tx) => {
        const shots = await db.videoRunStep.findMany({
          where: { runId: id, key: `shot-${ordinal}` },
          orderBy: { attempt: "desc" },
        });
        const latest = shots[0];
        if (!latest) throw new ConflictException("Reshoot source unavailable");
        const source = shots.find((step) => step.id === sourceStepId);
        if (!source) throw new ConflictException("Reshoot source changed");
        const replacement = await replayedReshoot(db, current, ordinal, source, shots);
        if (replacement) {
          const rewound = current.state === "CRITIC" && replacement.state === "PENDING";
          if (rewound) {
            await this.fenceCritics(context, db, tx, current);
            await db.videoRun.updateMany({ where: { id }, data: { state: "GENERATING" } });
          }
          return {
            value: replacement.id,
            eventType: "reshoot_replayed",
            payload: {
              ordinal,
              attempt: replacement.attempt,
              ...(rewound && { from: "CRITIC", to: "GENERATING" }),
            },
          };
        }
        if (current.state !== "CRITIC" || source.id !== latest.id || source.state !== "SUCCEEDED")
          throw new ConflictException("Reshoots require a settled shot at the critic boundary");
        await this.fenceCritics(context, db, tx, current);
        if (!hasSettledCharge(await readAdmission(tx, context, source)))
          throw new ConflictException("Reconcile the reshoot source before editing");
        return createReshoot(db, current, ordinal, source);
      },
    );
    await this.runs.events?.publish(result.event);
    if (result.value) {
      const current = await this.runs.store.get(context, id);
      if (current.state === "GENERATING") await this.runs.enqueue(context, current);
    }
    return result.value;
  }
  private async assertGenerationResumable(db: Scoped, current: Run): Promise<void> {
    if (
      current.state === "NEEDS_HUMAN" &&
      (await db.videoRunStep.findFirst({
        where: {
          runId: current.id,
          key: { startsWith: "shot-" },
          state: "FAILED",
          error: { path: ["code"], equals: "PROVIDER_REFUSED" },
        },
      }))
    )
      throw new ConflictException("Refused shot requires human resolution");
    if (current.state === "NEEDS_HUMAN" && (await generationFailure(db, current.id)))
      throw new ConflictException("Required generation input failed");
  }
}

function resumeTarget(current: Run): Run["state"] {
  if (current.state === "PAUSED_BUDGET") return "GENERATING";
  const clearedStop =
    current.pauseReason === "EMERGENCY_STOP" && resumableStoppedStages.includes(current.state);
  const abandoned = current.pauseReason === "OPERATOR_ABANDONED";
  const resolved =
    current.pauseReason?.startsWith("RECONCILE_REQUIRED") &&
    ["SCRIPTING", "SHOT_PLANNING", "GENERATING", "ASSEMBLING", "CRITIC"].includes(current.state);
  if (clearedStop || resolved || abandoned) return current.state;
  if (current.state === "NEEDS_HUMAN") return "GENERATING";
  throw new ConflictException("Run cannot resume");
}

async function assertAssemblyResumable(db: Scoped, run: Run): Promise<void> {
  const failure = await terminalRenderFailure(db, run);
  if (!failure) return;
  if (failure.code === SAVED_CAPTION_PLAN_UNUSABLE)
    throw new ConflictException(
      failure.message ?? "The saved plan cannot resume. Start a new Short.",
    );
  throw new ConflictException(
    "The local render cannot resume. Check the recorded assembly failure before making a new Short.",
  );
}
