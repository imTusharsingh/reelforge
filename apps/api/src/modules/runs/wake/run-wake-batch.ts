import { z } from "zod";
import type { RunJob } from "../runs.types.js";
import { consumeRunWake } from "./run-wake-consumer.js";

const envelope = z.object({
  Records: z
    .array(
      z.object({
        messageId: z.string().min(1).max(256),
        body: z.string().max(4096),
      }),
    )
    .max(10),
});

export async function runWakeBatch(
  db: Parameters<typeof consumeRunWake>[0],
  event: unknown,
  process: (job: RunJob) => Promise<number | null>,
): Promise<{ batchItemFailures: { itemIdentifier: string }[] }> {
  const { Records } = envelope.parse(event);
  const results = await Promise.all(
    Records.map(async (record): Promise<boolean> => {
      try {
        return (await consumeRunWake(db, JSON.parse(record.body) as unknown, process)) !== "busy";
      } catch {
        return false;
      }
    }),
  );
  return {
    batchItemFailures: Records.flatMap((record, index) =>
      results[index] ? [] : [{ itemIdentifier: record.messageId }],
    ),
  };
}
