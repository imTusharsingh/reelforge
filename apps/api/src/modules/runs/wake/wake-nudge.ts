import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { Database } from "../runs.types.js";
import { readWakeConfig, standardWakeQueueUrl } from "./wake-config.js";

export async function nextRelayDue(
  db: Pick<Database, "$queryRaw">,
  workspaceId: string | null = null,
): Promise<Date | null> {
  const rows = await db.$queryRaw<{ due: Date | null }[]>`
    SELECT min(greatest(available_at, lease_until, processing_until)) AS due
    FROM run_wakes
    WHERE published_at IS NULL AND completed_at IS NULL
      AND (${workspaceId}::uuid IS NULL OR workspace_id = ${workspaceId}::uuid)
  `;
  return rows[0]?.due ?? null;
}

export function relayDelaySeconds(due: Date, now = Date.now()): number {
  // Standard SQS supports up to 15 minutes of per-message delay. A long delay
  // takes another bounded hop rather than parking any poller.
  return Math.min(900, Math.max(1, Math.ceil((due.getTime() - now) / 1000)));
}

export async function nudgeRelay(
  client: Pick<SQSClient, "send">,
  queueUrl: string,
  delay = 0,
  timeoutMs = 1000,
): Promise<void> {
  const queue = standardWakeQueueUrl(queueUrl, "RUN_WAKE_NUDGE_QUEUE_URL");
  const sent = await client.send(
    new SendMessageCommand({
      QueueUrl: queue,
      DelaySeconds: delay,
      MessageBody: '{"v":1,"type":"relay"}',
    }),
    { abortSignal: AbortSignal.timeout(timeoutMs) },
  );
  if (!sent.MessageId) throw new Error("The relay nudge was not acknowledged");
}

/** A best-effort signal after a commit. A missing signal never discards the durable wake. */
export async function bestEffortRelayNudge(): Promise<void> {
  if (process.env.RUN_QUEUE_BACKEND !== "outbox") return;
  let client: SQSClient | undefined;
  try {
    const { nudgeQueueUrl, region } = readWakeConfig();
    client = new SQSClient({ region, maxAttempts: 1 });
    await nudgeRelay(client, nudgeQueueUrl);
  } catch {
    // An independently deployed low-frequency repair tick recovers a lost signal.
  } finally {
    client?.destroy();
  }
}
