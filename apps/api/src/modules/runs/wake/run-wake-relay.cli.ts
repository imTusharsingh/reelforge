import { SQSClient } from "@aws-sdk/client-sqs";
import { createDatabaseClient } from "@reelforge/database";
import { relayRunWakes } from "./run-wake-outbox.js";
import { sqsWakeTransport } from "./sqs-wake-transport.js";

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const queueUrl = process.env.RUN_WAKE_QUEUE_URL?.trim();
  const region = process.env.AWS_REGION?.trim();
  if (!databaseUrl || !queueUrl || !region) throw new Error("Wake relay configuration missing");
  const client = new SQSClient({ region, maxAttempts: 2 });
  const db = createDatabaseClient(databaseUrl, 4);
  try {
    const result = await relayRunWakes(db, sqsWakeTransport(client, queueUrl));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    client.destroy();
    await db.$disconnect();
  }
}

try {
  await main();
} catch {
  process.stderr.write("ReelFurnace wake relay failed. Check its queue and database settings.\n");
  process.exitCode = 1;
}
