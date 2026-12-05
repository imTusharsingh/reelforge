import { parkedRenderTask } from "../../render-task/render-task-journal.js";
import { supersededText } from "../usage-budget/text-reask.js";
import { canOwnerConfirmText } from "../usage-budget/text-attempt-owner.js";
import { completedStages } from "./completed-stages.js";
import { approvedRunMaximum, claimedRunCost, pinnedBudget } from "../usage-budget/run-envelope.js";
import {
  ASSEMBLY_BUDGET_OVERRUN,
  canAdvancePastRender,
  RENDER_RECONCILIATION_REQUIRED,
  RENDER_SHUTDOWN_CONFIRMED,
  RENDER_WRITER_UPGRADE_REQUIRED,
} from "./run-render-stage.js";
import { MAX_SHOT_RESHOOTS, shotReshoots } from "./shot-reshoots.js";
import { currentContext, formatTraceparent, parseTraceparent } from "@reelforge/observability";
import { countApprovedShorts } from "../channel/brief-approvals.js";
import { RunsArtifacts } from "./runs.artifacts.js";
import { assertVideoRunLanguage, assertVideoRunPace } from "../composition/video-run-language.js";
import { randomUUID } from "node:crypto";
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Optional,
  Inject,
  NotFoundException,
} from "@nestjs/common";
import { autonomyPolicy, StoredChannelBriefSchema, type VideoRunState } from "@reelforge/contracts";
import { audioOwnerHold, setSubmissionHold } from "./run-audio.js";
import { activeSubmissionHold, clearResolvedSubmissionHold } from "./run-outcomes.js";
import { RunsStore, transitionLocked } from "./runs.store.js";
import {
  json,
  type Context,
  type Run,
  type RunJob,
  type Step,
  type Json,
  type Transaction,
} from "./runs.types.js";
import type { RunQueueHealth, RunQueuePort } from "./runs.queue.js";
import type { ProviderKeyPins } from "../openai/provider-key-version.js";
import { defaultProviderModels, type ProviderModels } from "@reelforge/ai-providers";
import { WorkspaceModels } from "../openai/workspace-models.js";
import { ProviderKeys } from "../openai/provider-keys.js";
import { bestEffortRelayNudge } from "./wake/wake-nudge.js";
import { recordActiveRunWake } from "./wake/wake-queue.js";
import type { RunsEvents } from "./runs.events.js";

@Injectable()
export class RunsService {
  public async queueHealth(): Promise<RunQueueHealth> {
    return this.queue?.health() ?? "NOT_CONFIGURED";
  }

  public probeHeldDirector?: (context: Context, runId: string, stepId: string) => Promise<void>;
  public queue: RunQueuePort | null = null;
  public events: RunsEvents | null = null;
  public constructor(
    public readonly store: RunsStore,
    public readonly artifacts: RunsArtifacts,
    @Inject(ProviderKeys) private readonly keys: Pick<
      ProviderKeys,
      "requireGenerationKey" | "pinGenerationKeys"
    >,
    @Optional() private readonly workspaceModels?: WorkspaceModels,
  ) {}
  public editor(context: Context): void {
    if (context.role === "VIEWER") throw new ForbiddenException("Editor permission required");
  }
  public async create(
    context: Context,
    briefId: string,
    idempotencyKey: string,
    approvedMaxMinor?: number,
  ): Promise<Run> {
    this.editor(context);
    const db = this.store.scoped(context);
    const previous = await db.videoRun.findFirst({ where: { idempotencyKey } });
    if (previous) return this.replay(previous, briefId, approvedMaxMinor);
    const briefRow = await db.channelBrief.findFirst({ where: { id: briefId } });
    if (!briefRow) throw new NotFoundException("Brief not found");
    const brief = StoredChannelBriefSchema.parse(briefRow.document);
    if (
      brief.id !== briefRow.id ||
      brief.workspaceId !== context.workspaceId ||
      brief.version !== briefRow.version ||
      brief.channelId !== briefRow.channelId
    )
      throw new ConflictException("Brief ownership/version mismatch");
    assertApprovedMaximum(approvedMaxMinor, brief.budgetPolicy.hardCapMinor);
    await this.assertAdmission(context, brief);
    const approvedShorts = await countApprovedShorts(db, brief.channelId);
    const requestContext = currentContext(),
      traceparent = requestContext && formatTraceparent(requestContext);
    try {
      const created = await this.store.db.$transaction(async (tx) => {
        const scoped = this.store.scoped(context, tx);
        const run = await scoped.videoRun.create({
          data: {
            workspaceId: context.workspaceId,
            channelId: brief.channelId,
            channelBriefId: brief.id,
            channelBriefVersion: brief.version,
            requestedAutonomy: brief.requestedAutonomy,
            effectiveAutonomy: autonomyPolicy(brief.requestedAutonomy, approvedShorts).effective,
            approvedShortsAtStart: approvedShorts,
            idempotencyKey,
            correlationId: randomUUID(),
            revision: 1,
            inputSnapshot: json({
              brief,
              ...(approvedMaxMinor !== undefined && { approvedMaxMinor }),
              actorId: context.userId,
              ...(await this.providerSnapshot(context, tx)),
              ...(traceparent ? { traceparent } : {}),
            }),
          },
        });
        await this.recordCreation(scoped, tx, run);
        return run;
      });
      if (this.store.useWakeOutbox) await bestEffortRelayNudge();
      return created;
    } catch (error) {
      const winner = await db.videoRun.findFirst({ where: { idempotencyKey } });
      if (winner) return this.replay(winner, briefId, approvedMaxMinor);
      throw error;
    }
  }
  private async recordCreation(
    scoped: ReturnType<RunsStore["scoped"]>,
    tx: Transaction,
    run: Run,
  ): Promise<void> {
    await scoped.runEvent.create({
      data: {
        workspaceId: run.workspaceId,
        runId: run.id,
        sequence: 1,
        type: "created",
        correlationId: run.correlationId,
        payload: { state: "PLANNING" },
      },
    });
    if (this.store.useWakeOutbox) await recordActiveRunWake(tx, run, run.revision);
  }
  private async providerSnapshot(
    context: Context,
    tx: Transaction,
  ): Promise<{ providerKeyPins?: ProviderKeyPins; providerModels: ProviderModels }> {
    const pins = await this.keys.pinGenerationKeys(context, tx);
    const providerModels =
      (await this.workspaceModels?.resolve(context, tx)) ?? defaultProviderModels;
    return { providerModels, ...(pins && { providerKeyPins: pins }) };
  }
  private async assertAdmission(
    context: Context,
    brief: ReturnType<typeof StoredChannelBriefSchema.parse>,
  ): Promise<void> {
    assertVideoRunPace(brief.narratorVoice?.pace);
    assertVideoRunLanguage(() => brief.languages.narration);
    await this.keys.requireGenerationKey(context);
  }
  private replay(run: Run, briefId: string, approvedMaxMinor?: number): Run {
    if (run.channelBriefId !== briefId || approvedRunMaximum(run) !== approvedMaxMinor)
      throw new ConflictException("Idempotency key reused with different input");
    return run;
  }
  public async attachJob(
    context: Context,
    step: Step,
    providerJobId: string,
    output?: Json,
  ): Promise<Step> {
    const saved = await this.store.mutate(
      context,
      step.runId,
      "provider_submitted",
      async (db, currentRun, tx) => {
        if (step.key.startsWith("media:text:"))
          throw new ConflictException("Text receipts must be ingested into the evidence journal");
        const changed = await db.videoRunStep.updateMany({
          where: {
            id: step.id,
            runId: step.runId,
            state: "RUNNING",
            idempotencyKey: step.idempotencyKey,
            providerJobId: null,
          },
          data: {
            providerJobId,
            state: "WAITING_EXTERNAL",
            ...(output !== undefined ? { output } : {}),
          },
        });
        const current = await db.videoRunStep.findFirstOrThrow({ where: { id: step.id } });
        if (!changed.count && current.providerJobId !== providerJobId)
          throw new ConflictException("Provider job claim changed");
        await clearResolvedSubmissionHold(db, tx, currentRun, step.id);
        return {
          value: current,
          payload: { providerJobId, idempotencyKey: step.idempotencyKey },
          stepId: step.id,
        };
      },
    );
    await this.events?.publish(saved.event);
    return saved.value;
  }
  public async enqueue(context: Context, run: Run): Promise<void> {
    if (
      run.state === "CANCELED" ||
      run.pauseReason === "EMERGENCY_STOP" ||
      run.pauseReason === ASSEMBLY_BUDGET_OVERRUN ||
      run.pauseReason === RENDER_RECONCILIATION_REQUIRED ||
      run.pauseReason === RENDER_WRITER_UPGRADE_REQUIRED ||
      run.pauseReason === RENDER_SHUTDOWN_CONFIRMED ||
      run.pauseReason?.startsWith("RECONCILE_REQUIRED") ||
      run.pauseReason === "OPERATOR_ABANDONED" ||
      run.pauseReason === "CANCEL_REQUESTED" ||
      (this.queue && (await audioOwnerHold(this.store.scoped(context), run)))
    )
      return;
    const job = this.job(context, run.id);
    if (run.state === "ASSEMBLING") job.assembly = true;
    const snapshot = run.inputSnapshot;
    if (
      !job.traceparent &&
      snapshot &&
      typeof snapshot === "object" &&
      !Array.isArray(snapshot) &&
      typeof snapshot.traceparent === "string" &&
      parseTraceparent(snapshot.traceparent)
    )
      job.traceparent = snapshot.traceparent;
    if (
      run.state === "PLANNING" ||
      run.state === "SCRIPTING" ||
      run.state === "SHOT_PLANNING" ||
      run.state === "CRITIC"
    )
      job.stage = run.state;
    await this.queue?.enqueue(job, run.revision);
  }
  public async move(
    context: Context,
    run: Run,
    state: VideoRunState,
    reason: string | null = null,
  ): Promise<boolean> {
    const result = await this.store.mutate(
      context,
      run.id,
      "transition",
      async (db, current, tx) => {
        const renderAdvanceAllowed = await canAdvancePastRender(db, current, state);
        const advances =
          state === "SCRIPTING" ||
          state === "SHOT_PLANNING" ||
          state === "GENERATING" ||
          state === "ASSEMBLING" ||
          state === "CRITIC" ||
          state === "AWAITING_APPROVAL";
        // A pending correction still needs a durable hold even if rendering has not completed.
        // But never replace an existing render pause while discarding stale advancement.
        const hold =
          advances && (renderAdvanceAllowed || !current.pauseReason)
            ? await activeSubmissionHold(db, tx, current)
            : null;
        if (hold) {
          if (
            current.pauseReason !== "EMERGENCY_STOP" &&
            !current.pauseReason?.startsWith("RECONCILE_REQUIRED")
          )
            await setSubmissionHold(db, current, hold);
          return {
            value: false,
            payload: { reason: hold },
            eventType: "reconcile_required",
          };
        }
        if (!renderAdvanceAllowed)
          return { value: false, payload: { stale: true }, eventType: "stage_advance_discarded" };
        await transitionLocked(db, current, state, reason, run.revision);
        return { value: true, payload: { from: current.state, to: state, reason } };
      },
    );
    await this.events?.publish(result.event);
    return result.value;
  }
  public async detail(context: Context, id: string): Promise<unknown> {
    await this.artifacts.refreshManifests(context, id);
    const run = await this.store.get(context, id),
      db = this.store.scoped(context);
    const [steps, envelope, requests, completed, slot, heldRender] = await Promise.all([
      db.videoRunStep.findMany({
        where: { runId: id },
        orderBy: [{ key: "asc" }, { attempt: "asc" }],
      }),
      db.budgetEnvelope.findFirst({ where: { runId: id } }),
      shotReshoots(db, id),
      completedStages(db, id, run.revision),
      run.state === "SCHEDULED"
        ? this.store.db.v9PublishSlot.findFirst({
            where: { workspaceId: context.workspaceId, runId: id },
            select: { id: true },
          })
        : null,
      context.role === "OWNER" &&
      ["LOCAL_RENDER_FAILED", "RENDER_SHUTDOWN_CONFIRMED"].includes(run.pauseReason ?? "")
        ? parkedRenderTask(this.store, context, run)
        : null,
    ]);
    const cap = pinnedBudget(run).hardCapMinor;
    return {
      run: { ...run, publishingSlotReserved: slot !== null },
      canCheckStoppedRender:
        !!heldRender &&
        (heldRender.verifyBeforeReplacement || run.pauseReason === "LOCAL_RENDER_FAILED"),
      steps: await this.stepViews(context, run, steps),
      envelope,
      pinnedHardCapMinor: cap,
      remainingBudgetMinor: Math.max(0, cap - claimedRunCost(steps)),
      completedStages: completed,
      remainingReshoots: Object.fromEntries(
        [...new Set(steps.map((step) => step.key))]
          .filter((key) => key.startsWith("shot-"))
          .map((key) => [
            key,
            Math.max(0, MAX_SHOT_RESHOOTS - requests.filter((r) => r.key === key).length),
          ]),
      ),
      artifactUrls: steps.map((step) => ({
        stepId: step.id,
        artifacts: this.artifacts.views(context, id, step.id, this.artifacts.forStep(step)),
      })),
    };
  }

  private async stepViews(
    context: Context,
    run: Run,
    steps: Step[],
  ): Promise<(Step & { confirmTerminalText: boolean; awaitingReconciliation: boolean })[]> {
    const reaskedKeys = new Set(steps.filter(supersededText).map((step) => step.key));
    return Promise.all(
      steps.map(async (step) => {
        const held =
          !!run.pauseReason?.startsWith("RECONCILE_REQUIRED") && step.state === "RUNNING";
        const named = !!run.pauseReason?.includes(step.id);
        const candidate =
          step.key.startsWith("media:text:") &&
          (run.state === "CANCELED" ||
            (held && named && !reaskedKeys.has(step.key)) ||
            (run.state === "FAILED" && step.state === "FAILED"));
        return {
          ...step,
          confirmTerminalText:
            candidate && (await canOwnerConfirmText(this.store.db, step, context, this.artifacts)),
          awaitingReconciliation:
            held && (named || step.key === run.state || step.key === "planning:manifest:v1"),
        };
      }),
    );
  }
  public job(context: Context, runId: string, stepId?: string): RunJob {
    const active = currentContext();
    return {
      ...(active ? { traceparent: formatTraceparent(active) } : {}),
      workspaceId: context.workspaceId,
      userId: context.userId,
      runId,
      ...(stepId ? { stepId } : {}),
    };
  }
}

function assertApprovedMaximum(approved: number | undefined, briefMax: number): void {
  if (
    approved !== undefined &&
    (!Number.isSafeInteger(approved) || approved <= 0 || approved > Math.min(800, briefMax))
  )
    throw new ConflictException("Approved maximum exceeds the saved Brief limit or is invalid");
}
