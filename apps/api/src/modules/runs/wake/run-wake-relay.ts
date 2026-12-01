import { SQSClient } from "@aws-sdk/client-sqs";
import { createDatabaseClient } from "@reelforge/database";
import { relayRunWakes } from "./run-wake-outbox.js";
import { nextRelayDue, nudgeRelay, relayDelaySeconds } from "./wake-nudge.js";
import { sqsWakeTransport } from "./sqs-wake-transport.js";

/** A bounded wake relay function; importing it never starts a scheduler or a connection. */
export async function handler(): ReturnType<typeof relayRunWakes> {
  return relay(false);
}

export async function repairHandler(): ReturnType<typeof relayRunWakes> {
  return relay(true);
}

async function relay(repair: boolean): ReturnType<typeof relayRunWakes> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const queueUrl = process.env.RUN_WAKE_QUEUE_URL?.trim();
  const nudgeQueue = process.env.RUN_WAKE_NUDGE_QUEUE_URL?.trim();
  const region = process.env.AWS_REGION?.trim();
  if (!databaseUrl || !queueUrl || !region) throw new Error("Wake relay configuration missing");
  if (nudgeQueue && nudgeQueue === queueUrl)
    throw new Error("Relay and run queues must be separate");
  const client = new SQSClient({ region, maxAttempts: 2 });
  const db = createDatabaseClient(databaseUrl, 4);
  try {
    const result = await relayRunWakes(db, sqsWakeTransport(client, queueUrl), { repair });
    if (nudgeQueue) {
      const next = await nextRelayDue(db);
      if (next) await nudgeRelay(client, nudgeQueue, relayDelaySeconds(next), 5000);
    }
    return result;
  } finally {
    client.destroy();
    await db.$disconnect();
  }
}
