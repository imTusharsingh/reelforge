import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssemblyManifestSchema } from "@reelforge/contracts";
import { ECSClient, DescribeTaskDefinitionCommand } from "@aws-sdk/client-ecs";
import { FargateRenderTransport } from "../../render-task/fargate-render.js";
import { runStoredRenderTask, taskReference } from "../../render-task/stored-render-task.js";
import { runsFixture, type Tenant } from "../runs/runs.fixture.js";
import { runWakeBatch } from "../runs/wake/run-wake-batch.js";
import { relayRunWakes } from "../runs/wake/run-wake-outbox.js";
import { mediaPipeline } from "./media-pipeline.fixture.js";

const arn = "arn:aws:ecs:ap-south-1:123456789012:task/fixture/render123";
const config = {
  cluster: "arn:aws:ecs:ap-south-1:123456789012:cluster/fixture",
  taskDefinition: "arn:aws:ecs:ap-south-1:123456789012:task-definition/test:3",
  container: "render",
  subnets: ["subnet-aabb0011"],
  securityGroups: ["sg-aabb0011"],
  publicIp: false,
  writer: {
    protocol: "handoff-v2",
    taskDefinition: "arn:aws:ecs:ap-south-1:123456789012:task-definition/test:3",
    container: "render",
    image: "registry.example/render@sha256:" + "a".repeat(64),
  },
};

function isolatedEnv(): void {
  for (const key of ["VIDEO", "IMAGE", "TEXT", "TTS", "MUSIC"])
    vi.stubEnv(`GEMINI_${key}_MODEL`, `fixture-${key}`);
  vi.stubEnv("XAI_VIDEO_MODEL", "fixture-fallback");
  vi.stubEnv("REDIS_URL", "");
  vi.stubEnv("RUN_QUEUE_BACKEND", "outbox");
  vi.stubEnv("RUN_WAKE_NUDGE_QUEUE_URL", "");
  vi.stubEnv("RENDER_EXECUTOR", "fargate");
  vi.stubEnv("STORAGE_DRIVER", "s3");
  vi.stubEnv("AWS_REGION", "ap-south-1");
  vi.stubEnv("RENDER_FARGATE_CONFIG", JSON.stringify(config));
}

async function deliverReadyWakes(t: Tenant): Promise<number> {
  const addresses: unknown[] = [];
  await relayRunWakes(
    t.db,
    {
      send: async (address): Promise<void> => {
        addresses.push(address);
      },
    },
    { workspaceId: t.context.workspaceId },
  );
  for (const [index, address] of addresses.entries()) {
    const event = {
      Records: [
        {
          messageId: `fixture-${index}`,
          body: JSON.stringify(address),
        },
      ],
    };
    const process = t.engine.process.bind(t.engine);
    await expect(runWakeBatch(t.db, event, process)).resolves.toEqual({ batchItemFailures: [] });
    await expect(runWakeBatch(t.db, event, process)).resolves.toEqual({ batchItemFailures: [] });
  }
  return addresses.length;
}

async function skipFixtureDelay(t: Tenant): Promise<void> {
  await t.db.runWake.updateMany({
    where: { workspaceId: t.context.workspaceId, completedAt: null, publishedAt: null },
    data: { availableAt: new Date(0) },
  });
}

describe.skipIf(
  !process.env.DATABASE_URL ||
    !existsSync(process.env.FFMPEG_PATH ?? "/usr/bin/ffmpeg") ||
    !existsSync(process.env.FFPROBE_PATH ?? "/usr/bin/ffprobe"),
)("offline full-motion serverless rehearsal", () => {
  const fixture = runsFixture();
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("produces one complete Short through staged rendering and duplicate queue deliveries", async () => {
    isolatedEnv();
    vi.spyOn(ECSClient.prototype, "send").mockImplementation(async (command) => {
      if (!(command instanceof DescribeTaskDefinitionCommand))
        throw new Error("Unexpected ECS request");
      return {
        taskDefinition: {
          status: "ACTIVE",
          taskDefinitionArn: config.taskDefinition,
          containerDefinitions: [{ name: config.container, image: config.writer.image }],
        },
      };
    });
    const { t, native, renderer, assembly } = await mediaPipeline(fixture, 800, 6, false, true);
    const narration = vi.spyOn(native.tts, "submit");
    const music = vi.spyOn(native.music, "submit");
    const start = vi
      .spyOn(FargateRenderTransport.prototype, "start")
      .mockRejectedValueOnce(new Error("Fixture: Fargate accepted, response lost"))
      .mockResolvedValue(arn);
    vi.spyOn(FargateRenderTransport.prototype, "status").mockResolvedValue("pending");
    let staged = false;
    for (let turn = 0; turn < 50; turn++) {
      await skipFixtureDelay(t);
      expect(await deliverReadyWakes(t)).toBeGreaterThan(0);
      if (!staged && start.mock.calls.length >= 2) {
        expect(start.mock.calls[1]).toEqual(start.mock.calls[0]);
        const launch = start.mock.calls[0]?.[0] as { reference: unknown };
        await runStoredRenderTask(taskReference.parse(launch.reference), renderer, t.storage);
        staged = true;
      }
      if ((await t.store.get(t.context, t.run.id)).state === "AWAITING_APPROVAL") break;
    }
    expect(staged).toBe(true);
    expect(start).toHaveBeenCalledTimes(2);
    expect(native.submitted).toHaveLength(6);
    expect(narration).toHaveBeenCalledTimes(1);
    expect(music).toHaveBeenCalledTimes(1);

    const run = await t.store.get(t.context, t.run.id);
    expect(run.state).toBe("AWAITING_APPROVAL");
    const artifacts = await assembly.artifacts(t.context, run);
    const video = artifacts.find(({ kind }) => kind === "final")!;
    const manifest = artifacts.find(({ kind }) => kind === "manifest")!;
    const bytes = await t.storage.getObject({
      workspaceId: run.workspaceId,
      objectKey: video.objectKey,
    });
    expect(bytes.subarray(4, 8).toString("ascii")).toBe("ftyp");
    const info = AssemblyManifestSchema.parse(
      JSON.parse(
        (
          await t.storage.getObject({
            workspaceId: run.workspaceId,
            objectKey: manifest.objectKey,
          })
        ).toString(),
      ) as unknown,
    );
    expect(info).toMatchObject({
      durationSeconds: 30,
      width: 1080,
      height: 1920,
      videoChecksumSha256: video.checksumSha256,
    });
    expect(info.totalCostMinor).toBeGreaterThan(0);
    expect(info.totalCostMinor).toBeLessThanOrEqual(800);
  }, 180_000);
});
