import {
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  RunTaskCommand,
  StopTaskCommand,
} from "@aws-sdk/client-ecs";
import { describe, expect, it, vi } from "vitest";
import { FargateRenderTransport } from "./fargate-render.js";

const config = {
  cluster: "arn:aws:ecs:ap-south-1:123456789012:cluster/fixture",
  taskDefinition: "arn:aws:ecs:ap-south-1:123456789012:task-definition/fixture-render:3",
  container: "render",
  subnets: ["subnet-aabb0011"],
  securityGroups: ["sg-aabb0011"],
  publicIp: false,
};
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
