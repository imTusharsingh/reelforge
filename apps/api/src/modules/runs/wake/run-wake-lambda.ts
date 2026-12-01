import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule, mediaRuntimeGate } from "../../../app-module.js";
import { fargateSettings } from "../../composition/fargate-assembly.js";
import { VideoRunEngine } from "../../orchestration/video-run.engine.js";
import type { Database } from "../runs.types.js";
import { bestEffortRelayNudge } from "./wake-nudge.js";
import { runWakeBatch } from "./run-wake-batch.js";

type Runtime = {
  db: Database;
  engine: VideoRunEngine;
};
let runtime: Promise<Runtime> | undefined;

export async function handler(event: unknown): ReturnType<typeof runWakeBatch> {
  runtime ??= start().catch((error: unknown) => {
    runtime = undefined;
    throw error;
  });
  const { db, engine } = await runtime;
  const result = await runWakeBatch(db, event, engine.process.bind(engine));
  await bestEffortRelayNudge();
  return result;
}

async function start(): Promise<Runtime> {
  if (process.env.RUN_QUEUE_BACKEND !== "outbox" || process.env.REDIS_URL?.trim())
    throw new Error("Run wake handler requires the outbox backend and no Redis queue");
  if (process.env.RENDER_EXECUTOR === "fargate") fargateSettings();
  // Until render dispatch is fully separated, native media readiness remains a
  // hard prerequisite. Never admit a paid call on a worker unable to finish.
  await mediaRuntimeGate.activate();
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ["error", "warn"],
    abortOnError: false,
  });
  try {
    return { db: app.get<Database>("DATABASE"), engine: app.get(VideoRunEngine) };
  } catch (error) {
    await app.close();
    throw error;
  }
}
