import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Optional,
} from "@nestjs/common";
import {
  PublishingPackageSchema,
  VideoRunPublishingPackageSchema,
  type PublishingPackage,
} from "@reelforge/contracts";
import type { PrismaClient } from "@reelforge/database";
import { RunsStore } from "../runs/runs.store.js";
import type { Context, Run } from "../runs/runs.types.js";
import { reconnectRequired } from "./automation-client.js";
import { PublishingService } from "./publishing.service.js";
import { scheduledPublishingRuns } from "./automation-candidates.js";
import {
  InvalidNativePublishingPackage,
  VideoRunPublishingSource,
} from "./video-run-publishing-source.js";
import { AutomationSlots, type AutoSlot } from "./automation-slots.js";

@Injectable()
export class PublishingAutomation {
  public constructor(
    @Inject("DATABASE") private readonly db: PrismaClient,
    private readonly runs: RunsStore,
    private readonly slots: AutomationSlots,
    private readonly publishing: PublishingService,
    @Optional() private readonly native?: VideoRunPublishingSource,
  ) {}
  public async prepare(context: Context, id: string, now = new Date()): Promise<AutoSlot> {
    return (await this.prepareSlot(context, id, now)).slot;
  }
  private async prepareSlot(
    context: Context,
    id: string,
    now = new Date(),
    recordBlocked = false,
  ): Promise<{ slot: AutoSlot; nativeRevision?: number }> {
    this.editor(context);
    const run = await this.runs.get(context, id);
    await this.approval(context, run);
    const step = await this.runs.scoped(context).videoRunStep.findFirst({
      where: { runId: id, key: "PACKAGING", state: "SUCCEEDED" },
      orderBy: { attempt: "desc" },
    });
    if (!step) {
      if (!this.native || !publishingDryRun())
        throw new ConflictException({
          code: "VIDEO_RUN_LIVE_PUBLISHING_UNAVAILABLE",
          message:
            "This Short can be exported. Native YouTube scheduling is available only in explicit dry-run mode.",
        });
      return this.prepareNative(context, run, now, this.native).catch(async (error: unknown) => {
        if (recordBlocked && error instanceof InvalidNativePublishingPackage)
          await this.recordInvalidPackage(context, run);
        throw error;
      });
    }
    const output = step.output;
    const packaged = PublishingPackageSchema.parse(
      output && typeof output === "object" && !Array.isArray(output) ? output.result : null,
    );
    const slot = await this.slots.reserve(context, run, packaged, now);
    if (slot.scheduledPostId) return { slot };
    const post = await this.publishing.createScheduledPost(
      context,
      this.postInput(run, slot, PublishingPackageSchema.parse(slot.package)),
    );
    await this.db.v9PublishSlot.updateMany({
      where: { workspaceId: context.workspaceId, id: slot.id, scheduledPostId: null },
      data: { scheduledPostId: post.id },
    });
    return { slot: { ...slot, scheduledPostId: post.id } };
  }
  private async prepareNative(
    context: Context,
    run: Run,
    now: Date,
    source: VideoRunPublishingSource,
  ): Promise<{ slot: AutoSlot; nativeRevision: number }> {
    const packaged = await source.package(context, run);
    const slot = await this.slots.reserve(context, run, packaged, now);
    const pinned = VideoRunPublishingPackageSchema.safeParse(slot.package);
    if (!pinned.success || pinned.data.videoChecksumSha256 !== packaged.videoChecksumSha256)
      throw new InvalidNativePublishingPackage("The approved video differs from its reserved slot");
    return { slot, nativeRevision: run.revision };
  }
  private postInput(run: Run, slot: AutoSlot, packaged: PublishingPackage): unknown {
    const disclosureText = "This Short contains AI-generated video and audio.";
    return {
      clientRequestId: run.id,
      channelId: run.channelId,
      renderJobId: packaged.renderJobId,
      qualityReviewRunId: packaged.qualityReviewRunId,
      scheduledAt: slot.scheduledAt.toISOString(),
      disclosure: {
        decision: "DISCLOSE",
        disclosureText,
        reason: "ReelForge AI disclosure is always enabled",
      },
      destinations: [
        {
          platform: "YOUTUBE",
          socialAccountId: slot.socialAccountId,
          metadata: {
            platform: "YOUTUBE",
            title: packaged.title,
            description: `${packaged.description}\n\n${disclosureText}`,
            tags: packaged.tags,
            privacyStatus: "private",
            selfDeclaredMadeForKids: false,
          },
        },
      ],
    };
  }
  private async approval(context: Context, run: Run): Promise<void> {
    if (run.state !== "SCHEDULED" || run.pauseReason !== null)
      throw new ConflictException("Run has no current V8 approval");
    const evidence = await this.runs.scoped(context).runEvent.findFirst({
      where: { runId: run.id, type: { in: ["approved", "auto_approved"] } },
    });
    if (
      !evidence ||
      (evidence.type === "auto_approved" &&
        (run.effectiveAutonomy !== "L3" || run.approvedShortsAtStart < 10))
    )
      throw new ConflictException(
        "Publish requires V8 approval; first ten Shorts require a human tap",
      );
  }
  public async dispatch(context: Context, id: string): Promise<void> {
    this.editor(context);
    let slot: AutoSlot | null = null;
    try {
      const prepared = await this.prepareSlot(context, id, new Date(), true);
      slot = prepared.slot;
      if (prepared.nativeRevision !== undefined) {
        if (
          publishingDryRun() &&
          !slot.scheduledPostId &&
          ["QUEUED", "WAITING"].includes(slot.status)
        )
          await this.recordDryRun(context, id, slot.id, prepared.nativeRevision);
        return;
      }
      if (
        !slot.scheduledPostId ||
        ["COMPLETE", "DRY_RUN"].includes(slot.status) ||
        slot.status === "NEEDS_HUMAN"
      )
        return;
      const post = await this.publishing.getScheduledPost(context, slot.scheduledPostId);
      const destination = post.destinations[0];
      if (!destination) throw new ConflictException("Publishing destination missing");
      const attempted = destination.latestAttempt !== null;
      let result = attempted
        ? await this.publishing.reconcile(context, destination.id)
        : await this.publishing.publishNow(context, destination.id);
      if (attempted && result.destinations[0]?.status === "FAILED_RETRYABLE")
        result = await this.publishing.retry(context, destination.id);
      const published = result.destinations[0]?.status === "PUBLISHED";
      if (published && result.dryRun) {
        await this.recordDryRun(context, id, slot.id);
        return;
      }
      await this.db.v9PublishSlot.updateMany({
        where: { workspaceId: context.workspaceId, id: slot.id },
        data: { status: published ? "COMPLETE" : "WAITING", lastError: null },
      });
      if (published) {
        const run = await this.runs.get(context, id);
        if (run.state === "SCHEDULED")
          await this.runs.transition(context, id, run.revision, "PUBLISHED");
      }
    } catch (error) {
      await this.failure(context, id, slot, error);
    }
  }
  private async recordInvalidPackage(context: Context, approved: Run): Promise<void> {
    await this.runs.mutate(
      context,
      approved.id,
      "publishing_package_invalid",
      async (db, current) => {
        if (
          current.state !== "SCHEDULED" ||
          current.pauseReason ||
          current.revision !== approved.revision
        )
          throw new ConflictException("Run changed before recording publishing block");
        await db.videoRun.updateMany({
          where: { id: current.id },
          data: { pauseReason: "PUBLISHING_PACKAGE_INVALID" },
        });
        return { value: null, payload: { reason: "PUBLISHING_PACKAGE_INVALID" } };
      },
    );
  }
  private async recordDryRun(
    context: Context,
    id: string,
    slotId: string,
    revision?: number,
  ): Promise<void> {
    await this.runs.mutate(context, id, "publish_dry_run", async (db, current, tx) => {
      if (
        current.state !== "SCHEDULED" ||
        current.pauseReason ||
        (revision !== undefined && current.revision !== revision)
      )
        throw new ConflictException("Run changed before dry-run completion");
      await db.videoRun.updateMany({
        where: { id },
        data: { state: "PUBLISHED", pauseReason: "PUBLISH_DRY_RUN" },
      });
      const slot = await tx.v9PublishSlot.updateMany({
        where: {
          workspaceId: context.workspaceId,
          id: slotId,
          runId: id,
          status: { notIn: ["COMPLETE", "DRY_RUN"] },
        },
        data: { status: "DRY_RUN", lastError: null },
      });
      if (slot.count !== 1) throw new ConflictException("The publishing slot already changed");
      return { value: null, payload: { dryRun: true } };
    });
  }
  private async failure(
    context: Context,
    id: string,
    slot: AutoSlot | null,
    error: unknown,
  ): Promise<void> {
    if (error instanceof InvalidNativePublishingPackage) return;
    const reconnect = reconnectRequired(error);
    if (slot)
      await this.db.v9PublishSlot.updateMany({
        where: {
          workspaceId: context.workspaceId,
          id: slot.id,
          status: { notIn: ["COMPLETE", "DRY_RUN"] },
        },
        data: {
          status: reconnect ? "NEEDS_HUMAN" : "WAITING",
          lastError: reconnect ? "RECONNECT_YOUTUBE" : "PREFLIGHT_OR_RECONCILE_REQUIRED",
        },
      });
    if (!reconnect) {
      console.warn("[v9-publishing] preflight or reconciliation blocked", id);
      return;
    }
    await this.runs.mutate(context, id, "publishing_reconnect_required", async (db, run) => {
      if (run.state !== "SCHEDULED") throw new ConflictException("Run changed");
      // #131 explicitly requires a reconnect hold from the scheduled boundary; V1 remains frozen.
      await db.videoRun.updateMany({
        where: { id },
        data: { state: "NEEDS_HUMAN", effectiveAutonomy: "L2", pauseReason: "RECONNECT_YOUTUBE" },
      });
      return {
        value: null,
        payload: { reason: "RECONNECT_YOUTUBE", from: "SCHEDULED", to: "NEEDS_HUMAN" },
      };
    });
  }
  public async retry(context: Context, id: string): Promise<void> {
    this.editor(context);
    await this.runs.mutate(context, id, "publishing_reconnect_acknowledged", async (db, run) => {
      if (run.state !== "NEEDS_HUMAN" || run.pauseReason !== "RECONNECT_YOUTUBE")
        throw new ConflictException("No reconnect hold");
      await db.videoRun.updateMany({
        where: { id },
        data: { state: "SCHEDULED", pauseReason: null },
      });
      return { value: null, payload: { from: "NEEDS_HUMAN", to: "SCHEDULED" } };
    });
    await this.db.v9PublishSlot.updateMany({
      where: { workspaceId: context.workspaceId, runId: id },
      data: { status: "WAITING", lastError: null },
    });
    await this.dispatch(context, id);
  }
  public async tick(now: Date): Promise<void> {
    const workspaces = await this.db.workspace.findMany({ where: { archivedAt: null } });
    for (const workspace of workspaces) {
      const actor = await this.db.workspaceMembership.findFirst({
        where: { workspaceId: workspace.id, role: { in: ["OWNER", "EDITOR"] } },
      });
      if (!actor) continue;
      const context: Context = {
        workspaceId: workspace.id,
        userId: actor.userId,
        role: actor.role,
      };
      for await (const id of scheduledPublishingRuns(
        this.runs.scoped(context),
        now,
        publishingDryRun(),
      ))
        await this.dispatch(context, id).catch((error: unknown) => {
          console.warn(
            "[v9-publishing] candidate failed",
            id,
            error instanceof Error ? error.name : "unknown",
          );
        });
    }
  }
  private editor(context: Context): void {
    if (context.role === "VIEWER") throw new ForbiddenException("Editor required");
  }
}

function publishingDryRun(): boolean {
  return process.env.PUBLISH_DRY_RUN?.trim().toLowerCase() === "true";
}
