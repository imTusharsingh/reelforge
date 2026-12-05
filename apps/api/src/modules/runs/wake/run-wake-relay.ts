import { SQSClient } from "@aws-sdk/client-sqs";
import { createDatabaseClient } from "@reelforge/database";
import { relayRunWakes } from "./run-wake-outbox.js";
import { nextRelayDue, nudgeRelay, relayDelaySeconds } from "./wake-nudge.js";
import { readWakeConfig } from "./wake-config.js";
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
  if (!databaseUrl) throw new Error("Wake relay requires DATABASE_URL");
  const { queueUrl, nudgeQueueUrl, region } = readWakeConfig();
  const client = new SQSClient({ region, maxAttempts: 2 });
  const db = createDatabaseClient(databaseUrl, 4);
  try {
    const result = await relayRunWakes(db, sqsWakeTransport(client, queueUrl), { repair });
    const next = await nextRelayDue(db);
    if (next) await nudgeRelay(client, nudgeQueueUrl, relayDelaySeconds(next), 5000);
    return result;
  } finally {
    client.destroy();
    await db.$disconnect();
  }
}
