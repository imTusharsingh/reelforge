import { SQSClient } from "@aws-sdk/client-sqs";
import { createDatabaseClient } from "@reelforge/database";
import { relayRunWakes } from "./run-wake-outbox.js";
import { sqsWakeTransport } from "./sqs-wake-transport.js";

/** A bounded wake relay function; importing it never starts a scheduler or a connection. */
export async function handler(): ReturnType<typeof relayRunWakes> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const queueUrl = process.env.RUN_WAKE_QUEUE_URL?.trim();
  const region = process.env.AWS_REGION?.trim();
  if (!databaseUrl || !queueUrl || !region) throw new Error("Wake relay configuration missing");
  const client = new SQSClient({ region, maxAttempts: 2 });
  const db = createDatabaseClient(databaseUrl, 4);
  try {
    return await relayRunWakes(db, sqsWakeTransport(client, queueUrl));
  } finally {
    client.destroy();
    await db.$disconnect();
  }
}
