import {
  DescribeTaskDefinitionCommand,
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  RunTaskCommand,
  StopTaskCommand,
} from "@aws-sdk/client-ecs";
import { describe, expect, it, vi } from "vitest";
import { FargateRenderTransport } from "./fargate-render.js";
import { handoffCommand, handoffProtocol, referenceForWriter } from "./render-task-protocol.js";

const config = {
  cluster: "arn:aws:ecs:ap-south-1:123456789012:cluster/fixture",
  taskDefinition: "arn:aws:ecs:ap-south-1:123456789012:task-definition/fixture-render:3",
  container: "render",
  subnets: ["subnet-aabb0011"],
  securityGroups: ["sg-aabb0011"],
  publicIp: false,
};
const writer = {
  protocol: handoffProtocol,
  taskDefinition: config.taskDefinition,
  container: config.container,
  image: `fixture.example/renderer@sha256:${"b".repeat(64)}`,
} as const;
const ref = {
  workspaceId: "8448b925-3e38-4455-9c33-91ce2302be5c",
  runId: "dcc6f193-a20f-4368-95e1-69b191df8df9",
  attemptId: "e7bb94e8-751f-43ed-9de5-5d7fc6b6e12c",
  inputChecksumSha256: "a".repeat(64),
};
const arn = "arn:aws:ecs:ap-south-1:123456789012:task/fixture/aabb0011";
const epoch = new Date("2026-12-01T00:00:00.000Z");
const plan = { reference: ref, config, admittedAt: epoch.toISOString() };

function client(): ECSClient {
  return new ECSClient({
    region: "ap-south-1",
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
  });
}

describe("one-off Fargate render transport", () => {
  it("uses one exact task, stable replay token and pointer-only command", async () => {
    const ecs = client();
    const send = vi.spyOn(ecs, "send").mockImplementation((command) => {
      expect(command).toBeInstanceOf(RunTaskCommand);
      return Promise.resolve({ tasks: [{ taskArn: arn }], $metadata: {} });
    });
    try {
      const transport = new FargateRenderTransport(ecs);
      const now = epoch.getTime() + 1000;
      await expect(transport.start(plan, now)).resolves.toBe(arn);
      await expect(transport.start(plan, now + 1000)).resolves.toBe(arn);
      const sent = send.mock.calls.map(([command]) => (command as RunTaskCommand).input);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual(sent[0]);
      expect(sent[0]).toMatchObject({
        launchType: "FARGATE",
        count: 1,
        clientToken: ref.attemptId,
        overrides: {
          containerOverrides: [
            {
              name: config.container,
              command: [
                "node",
                "apps/api/dist/render-task/main.js",
                "--stored",
                ...Object.values(ref),
              ],
            },
          ],
        },
      });
      await expect(transport.start(plan, now + 45 * 60_000)).rejects.toThrow(
        "outside its retry window",
      );
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      ecs.destroy();
    }
  });

  it("checks the exact immutable task revision before admitting the versioned command", async () => {
    const ecs = client();
    const send = vi.spyOn(ecs, "send").mockImplementation((command) => {
      if (command instanceof DescribeTaskDefinitionCommand) {
        expect(command.input).toEqual({ taskDefinition: config.taskDefinition });
        return Promise.resolve({
          taskDefinition: {
            taskDefinitionArn: config.taskDefinition,
            status: "ACTIVE",
            containerDefinitions: [{ name: config.container, image: writer.image }],
          },
          $metadata: {},
        });
      }
      expect(command).toBeInstanceOf(RunTaskCommand);
      return Promise.resolve({ tasks: [{ taskArn: arn }], $metadata: {} });
    });
    try {
      const transport = new FargateRenderTransport(ecs);
      const verified = await transport.verifyWriter({ ...config, writer });
      const now = epoch.getTime() + 1000;
      await expect(transport.start({ ...plan, config: verified }, now)).resolves.toBe(arn);
      await expect(transport.start({ ...plan, config: verified }, now + 1000)).resolves.toBe(arn);
      const launches = send.mock.calls.filter(([command]) => command instanceof RunTaskCommand);
      expect(launches).toHaveLength(2);
      const [first, second] = launches.map(([command]) => (command as RunTaskCommand).input);
      expect(second).toEqual(first);
      expect(first?.clientToken).toBe(ref.attemptId);
      expect(first?.platformVersion).toBe("1.4.0");
      expect(first?.overrides?.containerOverrides?.[0]?.command).toEqual([
        "node",
        "apps/api/dist/render-task/main.js",
        handoffCommand,
        ...Object.values(ref),
        config.taskDefinition,
        config.container,
        writer.image,
        referenceForWriter(ref, writer).writer?.fence,
      ]);
      expect(
        send.mock.calls.filter(([command]) => command instanceof DescribeTaskDefinitionCommand),
      ).toHaveLength(1);
    } finally {
      ecs.destroy();
    }
  });

  it("does not submit a task for an absent, mismatched, or historical writer declaration", async () => {
    const ecs = client();
    const send = vi.spyOn(ecs, "send").mockImplementation((command) => {
      expect(command).toBeInstanceOf(DescribeTaskDefinitionCommand);
      return Promise.resolve({
        taskDefinition: {
          taskDefinitionArn: config.taskDefinition,
          status: "ACTIVE",
          containerDefinitions: [
            { name: config.container, image: `fixture.example/renderer@sha256:${"c".repeat(64)}` },
          ],
        },
        $metadata: {},
      });
    });
    try {
      const transport = new FargateRenderTransport(ecs);
      for (const candidate of [
        config,
        {
          ...config,
          writer: { ...writer, taskDefinition: config.taskDefinition.replace(/:3$/u, ":2") },
        },
        { ...config, writer: { ...writer, image: "fixture.example/renderer:latest" } },
        { ...config, writer: { ...writer, protocol: "unknown" } },
        { ...config, writer },
      ]) {
        await expect(transport.verifyWriter(candidate)).rejects.toThrow();
      }
      await expect(
        transport.start(
          { ...plan, config: { ...config, writer: { protocol: "unknown" } } },
          epoch.getTime(),
        ),
      ).rejects.toThrow("unsupported writer");
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls.some(([command]) => command instanceof RunTaskCommand)).toBe(false);
    } finally {
      ecs.destroy();
    }
  });

  it("rejects a container entrypoint or restart policy that bypasses one invocation", async () => {
    const ecs = client();
    let override: { entryPoint: string[] } | { restartPolicy: { enabled: boolean } };
    vi.spyOn(ecs, "send").mockImplementation(() =>
      Promise.resolve({
        taskDefinition: {
          taskDefinitionArn: config.taskDefinition,
          status: "ACTIVE",
          containerDefinitions: [{ name: config.container, image: writer.image, ...override }],
        },
        $metadata: {},
      }),
    );
    try {
      const transport = new FargateRenderTransport(ecs);
      for (const unsafe of [
        { entryPoint: ["legacy-render"] },
        { restartPolicy: { enabled: true } },
      ]) {
        override = unsafe;
        await expect(transport.verifyWriter({ ...config, writer })).rejects.toThrow(
          "immutable render writer",
        );
      }
    } finally {
      ecs.destroy();
    }
  });

  it("treats not visible as unknown rather than relaunching", async () => {
    const ecs = client();
    let exit: number | undefined;
    const send = vi.spyOn(ecs, "send").mockImplementation((command) => {
      expect(command).toBeInstanceOf(DescribeTasksCommand);
      return Promise.resolve({
        tasks:
          exit === undefined
            ? []
            : [
                {
                  taskArn: arn,
                  lastStatus: "STOPPED",
                  containers: [{ name: config.container, exitCode: exit }],
                },
              ],
        $metadata: {},
      });
    });
    try {
      const transport = new FargateRenderTransport(ecs);
      await expect(transport.status(config, arn)).resolves.toBe("unknown");
      exit = 1;
      await expect(transport.status(config, arn)).resolves.toBe("failed");
      exit = 0;
      await expect(transport.status(config, arn)).resolves.toBe("stopped");
      expect(send).toHaveBeenCalledTimes(3);
    } finally {
      ecs.destroy();
    }
  });
  it("limits abandoned-task discovery and stop calls to the pinned cluster and attempt", async () => {
    const ecs = client();
    const send = vi.spyOn(ecs, "send").mockImplementation((command) => {
      if (command instanceof ListTasksCommand) {
        expect(command.input).toEqual({
          cluster: config.cluster,
          startedBy: ref.attemptId,
          maxResults: 10,
        });
        return Promise.resolve({ taskArns: [arn], $metadata: {} });
      }
      expect(command).toBeInstanceOf(StopTaskCommand);
      expect((command as StopTaskCommand).input).toMatchObject({
        cluster: config.cluster,
        task: arn,
      });
      return Promise.resolve({ task: { taskArn: arn }, $metadata: {} });
    });
    try {
      const transport = new FargateRenderTransport(ecs);
      await expect(transport.activeTasks(config, ref.attemptId)).resolves.toEqual([arn]);
      await expect(
        transport.stop(config, arn.replace("task/fixture/", "task/foreign/")),
      ).rejects.toThrow("pinned ECS cluster");
      await transport.stop(config, arn);
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      ecs.destroy();
    }
  });

  it("rejects a paginated recovery listing even when its first page has one ARN", async () => {
    const ecs = client();
    const send = vi.spyOn(ecs, "send").mockImplementation((command) => {
      expect(command).toBeInstanceOf(ListTasksCommand);
      return Promise.resolve({ taskArns: [arn], nextToken: "next", $metadata: {} });
    });
    try {
      await expect(
        new FargateRenderTransport(ecs).activeTasks(config, ref.attemptId),
      ).rejects.toThrow("discovery is incomplete");
      expect(send).toHaveBeenCalledOnce();
    } finally {
      ecs.destroy();
    }
  });
});
