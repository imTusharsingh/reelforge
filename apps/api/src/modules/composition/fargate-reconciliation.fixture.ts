import { randomUUID } from "node:crypto";
import { vi, type MockInstance } from "vitest";
import { FargateRenderTransport, fargateConfig } from "../../render-task/fargate-render.js";
import { taskReference } from "../../render-task/stored-render-task.js";
import type { runsFixture } from "../runs/runs.fixture.js";
import type { Database } from "../runs/runs.types.js";
import { setupAssembly } from "./media-assembly.fixture.js";

export const arn = "arn:aws:ecs:ap-south-1:123456789012:task/test/aabb";
const deployment = {
  cluster: "arn:aws:ecs:ap-south-1:123456789012:cluster/test",
  taskDefinition: "arn:aws:ecs:ap-south-1:123456789012:task-definition/test:3",
  container: "render",
  subnets: ["subnet-aabb0011"],
  securityGroups: ["sg-aabb0011"],
  publicIp: false,
};

export const config = {
  ...deployment,
  writer: {
    protocol: "handoff-v1" as const,
    taskDefinition: deployment.taskDefinition,
    container: deployment.container,
    image: `example.com/reelfurnace/render@sha256:${"b".repeat(64)}`,
  },
};

export function configureFargate(): typeof config {
  vi.spyOn(FargateRenderTransport.prototype, "verifyWriter").mockResolvedValue({
    ...fargateConfig.parse(config),
    writer: config.writer,
  });
  vi.stubEnv("RENDER_EXECUTOR", "fargate");
  vi.stubEnv("RUN_QUEUE_BACKEND", "outbox");
  vi.stubEnv("STORAGE_DRIVER", "s3");
  vi.stubEnv("AWS_REGION", "ap-south-1");
  vi.stubEnv("RENDER_FARGATE_CONFIG", JSON.stringify(config));
  return config;
}

export async function createRun(
  fixture: ReturnType<typeof runsFixture>,
): ReturnType<typeof setupAssembly> {
  configureFargate();
  const data = await setupAssembly(fixture);
  const { t, run, plan, bindings } = data;
  vi.mocked(bindings.planning.saved).mockResolvedValue({
    ...plan,
    manifest: {
      ...plan.manifest,
      prompts: [
        {
          role: "scriptwriter",
          version: 2,
          templateVersionId: randomUUID(),
          promptSnapshotId: randomUUID(),
          configSnapshotId: randomUUID(),
          fingerprintSha256: "b".repeat(64),
        },
      ],
    },
  });
  await t.store.scoped(t.context).videoRunStep.create({
    data: {
      workspaceId: run.workspaceId,
      runId: run.id,
      key: "ASSEMBLING",
      state: "RUNNING",
      idempotencyKey: `${run.id}:ASSEMBLING:1`,
      input: {},
    },
  });
  const cue = { text: "Fixture", start: 0, end: 1 };
  vi.spyOn(bindings.renderer, "renderFromAssets").mockResolvedValue({
    video: Buffer.from("video"),
    cover: Buffer.from("cover"),
    words: [cue],
    highlights: [null],
    cues: [cue],
    duration: 30,
  });
  return data;
}

export async function nextSweep(db: Database, attemptId: string): Promise<void> {
  await db.$executeRaw`UPDATE run_render_tasks SET next_reap_at = clock_timestamp() WHERE attempt_id = ${attemptId}::uuid`;
}

export function getLaunch(start: MockInstance<FargateRenderTransport["start"]>): {
  reference: ReturnType<typeof taskReference.parse>;
  admittedAt: number;
} {
  const request = start.mock.calls[0]?.[0] as { reference: unknown; admittedAt: string };
  return {
    reference: taskReference.parse(request.reference),
    admittedAt: Date.parse(request.admittedAt),
  };
}
