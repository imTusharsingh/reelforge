import { ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { foundationWorkspaceGuard } from "@reelforge/database";
import { VIDEO_RUN_TRANSITIONS, type VideoRunState } from "@reelforge/contracts";
import { recordRunHold } from "../notifications/run-hold-notification.js";
import { continuationSnapshot, recordActiveRunWake } from "./wake/wake-queue.js";
import { RENDER_RECONCILIATION_REQUIRED, RENDER_SHUTDOWN_CONFIRMED } from "./run-render-stage.js";
import { scopedTransaction } from "./runs.transaction.js";
import {
  type Context,
  type Database,
  type Event,
  type Json,
  type Run,
  type Scoped,
  type Transaction,
} from "./runs.types.js";

@Injectable()
export class RunsStore {
  public useWakeOutbox = false;
  public constructor(@Inject("DATABASE") public readonly db: Database) {}
  public listRecoveryWorkspaces(): Promise<{ id: string; archivedAt: Date | null }[]> {
    return this.db.workspace.findMany({
      where: {
        OR: [
          { archivedAt: null },
          { providerCredentialVersions: { some: {} } },
          { videoRunStepRows: { some: { textRecoveryWork: { is: { dormant: false } } } } },
        ],
      },
      select: { id: true, archivedAt: true },
    });
  }
  public scoped(context: Context, tx?: Transaction): Scoped {
    return tx ? scopedTransaction(tx, context) : foundationWorkspaceGuard(this.db, context);
  }
  public async get(context: Context, id: string): Promise<Run> {
    const run = await this.scoped(context).videoRun.findFirst({ where: { id } });
    if (!run) throw new NotFoundException("Run not found");
    return run;
  }
  /** A run revision serializes ALL event/step/envelope mutations. Events commit with their state. */
  public async mutate<T>(
    context: Context,
    id: string,
    type: string,
    work: (
      db: Scoped,
      run: Run,
      tx: Transaction,
    ) => Promise<{ value: T; payload: Json; stepId?: string; eventType?: string }>,
  ): Promise<{ value: T; event: Event }> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.mutateOnce(context, id, type, work);
      } catch (error) {
        if (
          attempt >= 7 ||
          !(error instanceof ConflictException) ||
          error.message !== "Run revision conflict"
        )
          throw error;
      }
    }
  }
  private async mutateOnce<T>(
    context: Context,
    id: string,
    type: string,
    work: (
      db: Scoped,
      run: Run,
      tx: Transaction,
    ) => Promise<{ value: T; payload: Json; stepId?: string; eventType?: string }>,
  ): Promise<{ value: T; event: Event }> {
    return this.db.$transaction(async (tx) => {
      const db = this.scoped(context, tx);
      const run = await db.videoRun.findFirst({ where: { id } });
      if (!run) throw new NotFoundException("Run not found");
      const updated = await db.videoRun.updateMany({
        where: { id, revision: run.revision },
        data: { revision: run.revision + 1 },
      });
      if (updated.count !== 1) throw new ConflictException("Run revision conflict");
      const result = await work(db, run, tx);
      const current = await db.videoRun.findFirstOrThrow({
        where: { id },
        select: { state: true, pauseReason: true, inputSnapshot: true },
      });
      const { pauseReason } = current;
      await fenceInterruptedRender(tx, run, current);
      await recordRunHold(tx, run, current, run.revision + 1);
      const resumed = run.pauseReason !== null && pauseReason === null;
      if (this.useWakeOutbox && resumed && current.state === "GENERATING") {
        // A child may have acknowledged the old wake while this run was held.
        current.inputSnapshot = continuationSnapshot(current.inputSnapshot, run.revision + 1);
        await db.videoRun.updateMany({
          where: { id },
          data: { inputSnapshot: current.inputSnapshot },
        });
      }
      if (this.useWakeOutbox && (run.state !== current.state || resumed))
        await recordActiveRunWake(tx, { ...run, ...current }, run.revision + 1);

      // A sibling can place a hold while this step settles. Preserve both causes.
      const hold =
        pauseReason !== run.pauseReason && pauseReason?.startsWith("RECONCILE_REQUIRED")
          ? pauseReason
          : null;
      const payload = result.payload;
      const event = await db.runEvent.create({
        data: {
          workspaceId: context.workspaceId,
          runId: id,
          sequence: run.revision + 1,
          type: result.eventType ?? type,
          correlationId: run.correlationId,
          payload,
          stepId: result.stepId ?? null,
        },
      });
      if (hold && !announcesHold(event, hold))
        await appendHoldEvent(db, run, event.sequence + 1, hold);
      return { value: result.value, event };
    });
  }
  public async transition(
    context: Context,
    id: string,
    expectedRevision: number,
    state: VideoRunState,
    reason: string | null = null,
  ): Promise<Event> {
    const result = await this.mutate(context, id, "transition", (db, run) =>
      transitionLocked(db, run, state, reason, expectedRevision),
    );
    return result.event;
  }
  public async events(context: Context, id: string, after: number): Promise<Event[]> {
    await this.get(context, id);
    return this.scoped(context).runEvent.findMany({
      where: { runId: id, sequence: { gt: after } },
      orderBy: { sequence: "asc" },
      take: 500,
    });
  }
}

/** Apply a transition inside the caller's run mutation. */
export async function transitionLocked(
  db: Scoped,
  run: Run,
  state: VideoRunState,
  reason: string | null,
  expectedRevision = run.revision,
): Promise<{ value: null; payload: Json }> {
  if (run.pauseReason === "EMERGENCY_STOP")
    throw new ConflictException("Run halted at step boundary");
  if (run.revision !== expectedRevision || !VIDEO_RUN_TRANSITIONS[run.state].includes(state))
    throw new ConflictException("Illegal or stale run transition");
  await db.videoRun.updateMany({
    where: { id: run.id },
    data: {
      state,
      pauseReason: reason,
      ...(run.effectiveAutonomy === "L3" &&
      ["PAUSED_BUDGET", "NEEDS_HUMAN", "FAILED"].includes(state)
        ? { effectiveAutonomy: "L2" }
        : {}),
    },
  });
  return { value: null, payload: { from: run.state, to: state, reason } };
}

function announcesHold(event: Event, hold: string): boolean {
  const payload = event.payload;
  return (
    event.type === "reconcile_required" &&
    !!payload &&
    typeof payload === "object" &&
    "reason" in payload &&
    payload.reason === hold
  );
}

async function appendHoldEvent(
  db: Scoped,
  run: Run,
  sequence: number,
  hold: string,
): Promise<void> {
  // The original reason is used by receipt and release replay. Give the hold its own event.
  await db.videoRun.updateMany({ where: { id: run.id }, data: { revision: sequence } });
  await db.runEvent.create({
    data: {
      workspaceId: run.workspaceId,
      runId: run.id,
      correlationId: run.correlationId,
      sequence,
      type: "reconcile_required",
      payload: { reason: hold },
    },
  });
}

async function fenceInterruptedRender(
  tx: Transaction,
  run: Run,
  current: Pick<Run, "state" | "pauseReason">,
): Promise<void> {
  if (run.state !== "ASSEMBLING" || (current.state === "ASSEMBLING" && !current.pauseReason))
    return;
  const scope = { workspaceId: run.workspaceId, runId: run.id };
  await tx.runRenderTask.updateMany({
    where: { ...scope, replacementAuthorizedActorId: { not: null } },
    data: { replacementAuthorizedActorId: null },
  });
  if (
    (!current.pauseReason ||
      [RENDER_RECONCILIATION_REQUIRED, RENDER_SHUTDOWN_CONFIRMED].includes(current.pauseReason)) &&
    current.state !== "CANCELED" &&
    current.state !== "FAILED"
  )
    return;
  await tx.runRenderTask.updateMany({
    where: { ...scope, reapedAt: null, stopRequestedAt: null },
    data: { stopRequestedAt: new Date() },
  });
  await tx.runRenderTask.updateMany({
    where: { ...scope, OR: [{ adoptAfterExpiry: true }, { verifyBeforeReplacement: true }] },
    data: { adoptAfterExpiry: false, verifyBeforeReplacement: false },
  });
}
