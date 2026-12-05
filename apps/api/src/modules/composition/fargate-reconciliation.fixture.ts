import { isDeepStrictEqual } from "node:util";
import {
  ECSClient,
  DescribeTaskDefinitionCommand,
  RunTaskCommand,
  DescribeTasksCommand,
  ListTasksCommand,
  StopTaskCommand,
} from "@aws-sdk/client-ecs";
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
    protocol: "handoff-v2" as const,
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

export function fakeEcs(): {
  tasks: Map<string, { request: RunTaskCommand["input"]; taskArn: string; stopped: boolean }>;
  deliveries: RunTaskCommand["input"][];
  fault: { run: null | "before-commit" | "after-commit" | "denied"; history: boolean | "denied" };
  send: MockInstance<ECSClient["send"]>;
} {
  vi.mocked(FargateRenderTransport.prototype.verifyWriter).mockRestore();
  const tasks = new Map<
    string,
    { request: RunTaskCommand["input"]; taskArn: string; stopped: boolean }
  >();
  const deliveries: RunTaskCommand["input"][] = [];
  const fault = {
    run: null as null | "before-commit" | "after-commit" | "denied",
    history: true as boolean | "denied",
  };
  const send = vi.spyOn(ECSClient.prototype, "send").mockImplementation(async (command) => {
    if (command instanceof DescribeTaskDefinitionCommand) {
      if (command.input.taskDefinition !== config.taskDefinition)
        throw new Error("Wrong task definition");
      return {
        taskDefinition: {
          taskDefinitionArn: config.taskDefinition,
          status: "ACTIVE",
          containerDefinitions: [{ name: config.container, image: config.writer.image }],
        },
        $metadata: {},
      };
    }
    if (command instanceof RunTaskCommand) {
      const request = structuredClone(command.input);
      deliveries.push(request);
      const token = request.clientToken;
      if (!token) throw new Error("Missing ECS client token");
      const fail = fault.run;
      fault.run = null;
      if (fail === "denied")
        throw Object.assign(new Error("IAM denied this delivery"), {
          name: "AccessDeniedException",
        });
      if (fail === "before-commit") throw new Error("RunTask did not reach ECS");
      let task = tasks.get(token);
      if (task && !isDeepStrictEqual(task.request, request))
        throw new Error("Changed ECS replay bytes");
      if (!task) {
        task = {
          request,
          taskArn: `${config.cluster.replace(":cluster/", ":task/")}/${token}`,
          stopped: false,
        };
        tasks.set(token, task);
      }
      if (fail === "after-commit") throw new Error("RunTask reply lost after commit");
      return { tasks: [{ taskArn: task.taskArn }], $metadata: {} };
    }
    if (command instanceof DescribeTasksCommand) {
      if (fault.history === "denied")
        throw Object.assign(new Error("IAM denied status"), { name: "AccessDeniedException" });
      return {
        tasks: fault.history
          ? [...tasks.values()]
              .filter((task) => command.input.tasks?.includes(task.taskArn))
              .map((task) => ({
                taskArn: task.taskArn,
                lastStatus: task.stopped ? "STOPPED" : "RUNNING",
              }))
          : [],
        $metadata: {},
      };
    }
    if (command instanceof ListTasksCommand) {
      const task = command.input.startedBy && tasks.get(command.input.startedBy);
      return { taskArns: task && !task.stopped ? [task.taskArn] : [], $metadata: {} };
    }
    if (command instanceof StopTaskCommand) {
      const task = [...tasks.values()].find(
        (candidate) => candidate.taskArn === command.input.task,
      );
      if (task) task.stopped = true;
      return { task: task && { taskArn: task.taskArn, lastStatus: "STOPPED" }, $metadata: {} };
    }
    throw new Error("Unexpected fake ECS command");
  });
  return { tasks, deliveries, fault, send };
}

export async function createRun(
  fixture: ReturnType<typeof runsFixture>,
  useLegacyInputs = false,
): ReturnType<typeof setupAssembly> {
  configureFargate();
  if (useLegacyInputs) vi.stubEnv("RENDER_EXECUTOR", undefined);
  const data = await setupAssembly(fixture);
  if (useLegacyInputs) vi.stubEnv("RENDER_EXECUTOR", "fargate");
  const { t, run, plan, bindings } = data;
  if (useLegacyInputs)
    vi.spyOn(t.artifacts, "putRenderSource").mockImplementation((context, _run, kind, body, type) =>
      t.artifacts.put(context, kind, body, type),
    );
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
