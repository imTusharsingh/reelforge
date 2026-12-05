import type { INestApplicationContext } from "@nestjs/common";
import { DelayedError, Worker } from "bullmq";
import { parseRedisConnection } from "@reelforge/api/orchestration-queue";

/** Resolve the exported Nest runtime token without changing API package exports. */
type VideoRunsRuntime = Readonly<{
  queueName: string;
  process: (payload: unknown) => Promise<number | null>;
  recover: () => Promise<void>;
}>;
export type VideoRunsConsumer = Readonly<{
  recover: () => Promise<void>;
  close: () => Promise<void>;
}>;
export function videoRunConcurrency(value?: string): number {
  if (value === undefined) return 4;
  if (!/^(?:[1-9]|[12][0-9]|3[0-2])$/u.test(value))
    throw new Error("VIDEO_RUN_WORKER_CONCURRENCY must be an integer from 1 to 32");
  return Number(value);
}
export async function createVideoRunsConsumer(
  app: INestApplicationContext,
  redisUrl: string,
): Promise<VideoRunsConsumer> {
  const runtime = app.get<VideoRunsRuntime>("VIDEO_RUN_RUNTIME");
  const concurrency = videoRunConcurrency(process.env.VIDEO_RUN_WORKER_CONCURRENCY);
  const worker = new Worker<unknown>(
    runtime.queueName,
    async (job, token) => {
      const delay = await runtime.process(job.data);
      if (delay !== null) {
        await job.moveToDelayed(Date.now() + delay, token);
        throw new DelayedError();
      }
    },
    { connection: parseRedisConnection(redisUrl), concurrency },
  );
  worker.on("error", (error) => console.error("[video-run-worker] queue error", error));
  worker.on("failed", (_job, error) =>
    console.error("[video-run-worker] durable run paused or recoverable", error),
  );
  try {
    await worker.waitUntilReady();
    await runtime.recover();
  } catch (error) {
    await worker.close(true).catch(() => undefined);
    throw error;
  }
  console.info("[video-run-worker] ready", { queue: runtime.queueName, concurrency });
  return { recover: () => runtime.recover(), close: () => worker.close() };
}
