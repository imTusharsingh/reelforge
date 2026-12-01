import { createHash } from "node:crypto";
import { parseTraceparent } from "@reelforge/observability";
import { z } from "zod";
import type { RunQueueHealth, RunQueuePort } from "../runs.queue.js";
import {
  RunJobSchema,
  type Database,
  type Run,
  type RunJob,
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
const snapshotActor = z.object({ actorId: z.uuid(), traceparent: z.string().optional() });

/** Persist an engine continuation using the original actor unless explicitly rescheduled by an editor. */
export async function recordActiveRunWake(
  tx: Pick<Transaction, "runWake">,
  run: Pick<Run, "workspaceId" | "id" | "inputSnapshot"> & {
    state: Run["state"];
    pauseReason: string | null;
  },
  revision: number,
): Promise<void> {
  const stage = stages.safeParse(run.state).data;
  if (!stage || run.pauseReason) return;
  const snapshot = snapshotActor.safeParse(run.inputSnapshot).data;
  if (!snapshot) return;
  const job: RunJob = {
    workspaceId: run.workspaceId,
    userId: snapshot.actorId,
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
      for (const stepId of stepIds) {
        const child = { ...job, stepId };
        await recordRunWake(tx, child, `shot:${stepId}:${child.userId}`);
      }
      if (stepIds.length === 0) await persistWake(tx, job, revision, 0);
    });
    await bestEffortRelayNudge();
  }

  public async close(): Promise<void> {
    // Database ownership and shutdown remain with the Nest application context.
  }
}

function persistWake(
  tx: Pick<Transaction, "runWake">,
  job: RunJob,
  revision: number,
  delay: number,
): Promise<string> {
  const { traceparent: _trace, ...intent } = RunJobSchema.parse(job);
  const digest = createHash("sha256").update(JSON.stringify(intent)).digest("hex");
  return recordRunWake(tx, job, `run-step:${revision}:${digest}`, new Date(Date.now() + delay));
}
