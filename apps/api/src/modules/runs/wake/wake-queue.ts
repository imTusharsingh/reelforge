import { createHash } from "node:crypto";
import type { Prisma } from "@reelforge/database";
import { parseTraceparent } from "@reelforge/observability";
import { z } from "zod";
import type { RunQueueHealth, RunQueuePort } from "../runs.queue.js";
import {
  RunJobSchema,
  type Database,
  type Run,
  type RunJob,
  type Scoped,
  type Transaction,
} from "../runs.types.js";
import { bestEffortRelayNudge } from "./wake-nudge.js";
import { recordRunWake } from "./run-wake-outbox.js";

const stages = z.enum([
  "PLANNING",
  "SCRIPTING",
  "SHOT_PLANNING",
  "GENERATING",
  "ASSEMBLING",
  "CRITIC",
]);
const snapshotActor = z.object({
  actorId: z.uuid().optional(),
  continuationActorId: z.uuid().optional(),
  continuationRevision: z.int().nonnegative().optional(),
  traceparent: z.string().optional(),
});

export async function saveResume(
  db: Scoped,
  run: Pick<Run, "id" | "inputSnapshot" | "revision">,
  state: Run["state"],
  userId: string,
): Promise<void> {
  await db.videoRun.updateMany({
    where: { id: run.id },
    data: {
      state,
      pauseReason: null,
      inputSnapshot: continuationSnapshot(run.inputSnapshot, run.revision + 1, userId),
    },
  });
}

/** Automatic recovery advances child wake identity without changing who may run it. */
export function continuationSnapshot(
  prior: Run["inputSnapshot"],
  revision: number,
  userId?: string,
): Prisma.JsonObject {
  const snapshot = prior && typeof prior === "object" && !Array.isArray(prior) ? prior : {};
  return {
    ...snapshot,
    ...(userId && { continuationActorId: userId }),
    continuationRevision: revision,
  };
}

/** Keep the original actor or the last editor who explicitly resumed the run. */
export async function recordActiveRunWake(
  tx: Pick<Transaction, "runWake">,
  run: Pick<Run, "workspaceId" | "id" | "inputSnapshot"> & {
    state: Run["state"];
    pauseReason: string | null;
  },
  revision: number,
  actor?: string,
): Promise<void> {
  const stage = stages.safeParse(run.state).data;
  if (!stage || run.pauseReason) return;
  const snapshot = snapshotActor.safeParse(run.inputSnapshot).data;
  if (!snapshot) return;
  const userId = actor ?? snapshot.continuationActorId ?? snapshot.actorId;
  if (!userId) return;
  const job: RunJob = {
    workspaceId: run.workspaceId,
    userId,
    runId: run.id,
    ...(stage === "ASSEMBLING" ? { assembly: true } : stage === "GENERATING" ? {} : { stage }),
    ...(snapshot.traceparent &&
      parseTraceparent(snapshot.traceparent) && { traceparent: snapshot.traceparent }),
  };
  await persistWake(tx, job, revision, 0);
}

export class WakeQueue implements RunQueuePort {
  public constructor(private readonly db: Database) {}

  public async health(): Promise<RunQueueHealth> {
    try {
      await this.db.runWake.findFirst({ select: { id: true } });
      return "CONFIGURED";
    } catch {
      return "UNREACHABLE";
    }
  }

  public async enqueue(job: RunJob, revision: number, delay = 0): Promise<void> {
    await persistWake(this.db, job, revision, delay);
    await bestEffortRelayNudge();
  }

  public async fanout(job: RunJob, stepIds: string[], revision: number): Promise<void> {
    await this.db.$transaction(async (tx) => {
      const run = await tx.videoRun.findFirstOrThrow({
        where: { id: job.runId, workspaceId: job.workspaceId },
        select: { inputSnapshot: true, state: true, pauseReason: true },
      });
      const continuation = snapshotActor.parse(run.inputSnapshot);
      if (
        run.state !== "GENERATING" ||
        run.pauseReason ||
        (continuation.continuationActorId && continuation.continuationActorId !== job.userId)
      )
        return;
      const epoch = continuation.continuationRevision;
      for (const stepId of stepIds) {
        const child = { ...job, stepId };
        await recordRunWake(
          tx,
          child,
          `shot:${stepId}:${child.userId}${epoch === undefined ? "" : ":" + epoch}`,
        );
      }
      if (stepIds.length === 0) await persistWake(tx, job, revision, 0);
    });
    await bestEffortRelayNudge();
  }

  public async close(): Promise<void> {
    // Database ownership and shutdown remain with the Nest application context.
  }
}

export function persistWake(
  tx: Pick<Transaction, "runWake">,
  job: RunJob,
  revision: number,
  delay: number,
): Promise<string> {
  const { traceparent: _trace, ...intent } = RunJobSchema.parse(job);
  const digest = createHash("sha256").update(JSON.stringify(intent)).digest("hex");
  return recordRunWake(tx, job, `run-step:${revision}:${digest}`, new Date(Date.now() + delay));
}
