import { randomUUID } from "node:crypto";
import { z } from "zod";
import { json, RunJobSchema, type Database, type RunJob, type Transaction } from "../runs.types.js";

const leaseSeconds = 60;
const wakeKey = z.string().trim().min(1).max(160);
export const wakeMessage = z.strictObject({
  v: z.literal(1),
  wakeId: z.uuid(),
  workspaceId: z.uuid(),
});
type Message = z.infer<typeof wakeMessage>;
type Transport = { send(message: Message): Promise<void> };
type Claim = {
  id: string;
  workspaceId: string;
  failures: number;
};

/** Save the intent alongside the run/step mutation, without making a network call. */
export async function recordRunWake(
  tx: Pick<Transaction, "runWake">,
  job: RunJob,
  key: string,
  availableAt = new Date(),
): Promise<string> {
  const payload = RunJobSchema.parse(job);
  const { workspaceId, runId } = payload;
  const dedupeKey = wakeKey.parse(key);
  const row = await tx.runWake.upsert({
    where: { workspaceId_runId_dedupeKey: { workspaceId, runId, dedupeKey } },
    create: { workspaceId, runId, dedupeKey, job: json(payload), availableAt },
    update: {},
    select: { id: true, job: true },
  });
  if (jobIdentity(RunJobSchema.parse(row.job)) !== jobIdentity(payload))
    throw new Error("Run wake key already has a different job");
  return row.id;
}

function jobIdentity(job: RunJob): string {
  const { traceparent: _trace, ...stable } = job;
  return JSON.stringify(stable);
}

/**
 * One bounded relay tick. The lease is committed before queue I/O. A lost
 * acknowledgment can produce a duplicate message with the same wake ID.
 */
export async function relayRunWakes(
  db: Pick<Database, "$queryRaw" | "$executeRaw">,
  transport: Transport,
  options: { take?: number; workspaceId?: string; repair?: boolean } = {},
): Promise<{ sent: number; deferred: number; stale: number }> {
  const cap = z
    .int()
    .min(1)
    .max(20)
    .parse(options.take ?? 10);
  const tenant = options.workspaceId === undefined ? null : z.uuid().parse(options.workspaceId);
  const token = randomUUID();
  // A separate low-frequency repair tick recovers expired or dead-lettered
  // messages, without making every normal nudge wake a sleeping database.
  const repair = options.repair === true;
  const rows = await db.$queryRaw<Claim[]>`
    WITH due AS (
      SELECT id FROM run_wakes
      WHERE completed_at IS NULL AND available_at <= statement_timestamp()
        AND (published_at IS NULL OR (
          ${repair} AND repair_attempts < 2
          AND published_at <= statement_timestamp() - interval '1 hour'
        ))
        AND (${tenant}::uuid IS NULL OR workspace_id = ${tenant}::uuid)
        AND (processing_until IS NULL OR processing_until <= statement_timestamp())
        AND (lease_until IS NULL OR lease_until <= statement_timestamp())
      ORDER BY greatest(available_at, published_at), id
      LIMIT ${cap} FOR UPDATE SKIP LOCKED
    )
    UPDATE run_wakes AS wake
    SET repair_attempts = repair_attempts + CASE WHEN wake.published_at IS NULL THEN 0 ELSE 1 END,
        published_at = NULL, lease_token = ${token}::uuid,
        lease_until = statement_timestamp() + make_interval(secs => ${leaseSeconds})
    FROM due WHERE wake.id = due.id
    RETURNING wake.id, wake.workspace_id AS "workspaceId", wake.failures
  `;
  const outcomes = await Promise.all(rows.map((row) => sendClaim(db, transport, row, token)));
  return {
    sent: outcomes.filter((value) => value === "sent").length,
    deferred: outcomes.filter((value) => value === "deferred").length,
    stale: outcomes.filter((value) => value === "stale").length,
  };
}

async function sendClaim(
  db: Pick<Database, "$executeRaw">,
  transport: Transport,
  row: Claim,
  token: string,
): Promise<"sent" | "deferred" | "stale"> {
  try {
    await transport.send({ v: 1, workspaceId: row.workspaceId, wakeId: row.id });
  } catch {
    const backoff = Math.min(300, 2 ** Math.min(8, row.failures + 1));
    const result = await db.$executeRaw`
      UPDATE run_wakes SET lease_token = NULL, lease_until = NULL,
          failures = failures + 1,
          available_at = statement_timestamp() + make_interval(secs => ${backoff})
      WHERE id = ${row.id}::uuid AND lease_token = ${token}::uuid AND published_at IS NULL
    `;
    return result === 1 ? "deferred" : "stale";
  }
  const result = await db.$executeRaw`
    UPDATE run_wakes SET lease_token = NULL, lease_until = NULL,
        published_at = statement_timestamp()
    WHERE id = ${row.id}::uuid AND lease_token = ${token}::uuid AND published_at IS NULL
  `;
  return result === 1 ? "sent" : "stale";
}
