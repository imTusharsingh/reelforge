import { randomUUID } from "node:crypto";
import { z } from "zod";
import { RunJobSchema, type Database, type RunJob } from "../runs.types.js";
import { recordRunWake, wakeMessage } from "./run-wake-outbox.js";

type ConsumerDb = Pick<Database, "runWake" | "$queryRaw" | "$transaction">;
type Message = z.infer<typeof wakeMessage>;
type Status = "done" | "rescheduled" | "ignored" | "busy" | "superseded";
type Claimed = { runId: string; job: unknown };
const leaseSeconds = 16 * 60; // Exceeds the hard maximum execution time of a Lambda handler.
const nextDelay = z.int().min(0).max(86_400_000).nullable();

/** Consume one durable wake. The run engine retains all paid-call admission/evidence rules. */
export async function consumeRunWake(
  db: ConsumerDb,
  input: unknown,
  process: (job: RunJob) => Promise<number | null>,
): Promise<Status> {
  const message = wakeMessage.parse(input);
  const token = randomUUID();
  const row = await claim(db, message, token);
  if (!row) {
    const pending = await db.runWake.findFirst({
      where: { id: message.wakeId, workspaceId: message.workspaceId, completedAt: null },
      select: { processingToken: true },
    });
    return pending?.processingToken ? "busy" : "ignored";
  }
  try {
    const job = RunJobSchema.parse(row.job);
    if (job.workspaceId !== message.workspaceId || job.runId !== row.runId)
      throw new Error("Stored wake job does not match its run");
    const delay = nextDelay.parse(await process(job));
    return await finish(db, message, token, delay, job);
  } catch (error) {
    await db.runWake.updateMany({
      where: { id: message.wakeId, workspaceId: message.workspaceId, processingToken: token },
      data: { processingToken: null, processingUntil: null },
    });
    throw error;
  }
}

async function claim(
  db: ConsumerDb,
  message: Message,
  token: string,
): Promise<Claimed | undefined> {
  const rows = await db.$queryRaw<Claimed[]>`
    UPDATE run_wakes
       SET processing_token = ${token}::uuid,
           processing_until = statement_timestamp() + make_interval(secs => ${leaseSeconds})
     WHERE id = ${message.wakeId}::uuid AND workspace_id = ${message.workspaceId}::uuid
       AND completed_at IS NULL AND available_at <= statement_timestamp()
       AND (processing_until IS NULL OR processing_until <= statement_timestamp())
     RETURNING run_id AS "runId", job
  `;
  return rows[0];
}

async function finish(
  db: ConsumerDb,
  message: Message,
  token: string,
  delay: number | null,
  job: RunJob,
): Promise<Status> {
  // The next relay can start immediately after this commit. Its predecessor's
  // late ACK cannot overwrite the retry because its lease token is cleared here.
  return db.$transaction(async (tx) => {
    const count = await tx.$executeRaw`
    UPDATE run_wakes
       SET processing_token = NULL, processing_until = NULL,
           repair_attempts = CASE WHEN ${delay}::integer IS NULL THEN repair_attempts ELSE 0 END,
           lease_token = NULL, lease_until = NULL,
           completed_at = CASE WHEN ${delay}::integer IS NULL THEN statement_timestamp() ELSE NULL END,
           available_at = CASE WHEN ${delay}::integer IS NULL THEN available_at
                               ELSE statement_timestamp() + ${delay}::integer * interval '1 millisecond'
                          END,
           published_at = CASE WHEN ${delay}::integer IS NULL THEN coalesce(published_at, statement_timestamp()) ELSE NULL END
     WHERE id = ${message.wakeId}::uuid AND workspace_id = ${message.workspaceId}::uuid
       AND processing_token = ${token}::uuid AND completed_at IS NULL
  `;
    if (count !== 1) return "superseded";
    if (delay !== null) return "rescheduled";
    if (job.stepId && !job.collectOnly) {
      const child = await tx.videoRunStep.findFirst({
        where: {
          id: job.stepId,
          workspaceId: job.workspaceId,
          runId: job.runId,
          key: { startsWith: "shot-" },
          state: { in: ["SUCCEEDED", "FAILED"] },
          run: { state: "GENERATING", pauseReason: null },
        },
        select: { id: true },
      });
      if (child) {
        const parent = {
          workspaceId: job.workspaceId,
          runId: job.runId,
          userId: job.userId,
          ...(job.traceparent && { traceparent: job.traceparent }),
        };
        await recordRunWake(tx, parent, `settled-shot:${child.id}:${job.userId}`);
      }
    }
    return "done";
  });
}
