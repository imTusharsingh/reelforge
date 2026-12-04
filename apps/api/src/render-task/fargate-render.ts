import {
  DescribeTasksCommand,
  ListTasksCommand,
  RunTaskCommand,
  StopTaskCommand,
  type ECSClient,
} from "@aws-sdk/client-ecs";
import { z } from "zod";
import { taskReference } from "./stored-render-task.js";

const arnBase = "arn:[a-z-]+:ecs:[a-z0-9-]+:[0-9]{12}:";
export const fargateTaskArn = z.string().regex(new RegExp(`^${arnBase}task/[a-zA-Z0-9_/-]+$`, "u"));
export const fargateConfig = z.strictObject({
  cluster: z.string().regex(new RegExp(`^${arnBase}cluster/[a-zA-Z0-9_-]+$`, "u")),
  taskDefinition: z
    .string()
    .regex(new RegExp(`^${arnBase}task-definition/[a-zA-Z0-9_-]+:[0-9]+$`, "u")),
  container: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  subnets: z
    .array(z.string().regex(/^subnet-[a-f0-9]+$/u))
    .min(1)
    .max(16),
  securityGroups: z
    .array(z.string().regex(/^sg-[a-f0-9]+$/u))
    .min(1)
    .max(5),
  publicIp: z.boolean(),
});
const launchSchema = z.strictObject({
  reference: taskReference,
  config: fargateConfig,
  admittedAt: z.iso.datetime(),
});
export const renderLaunchWindowMs = 45 * 60_000;
export const renderReconciliationWindowMs = 20 * 60_000;

export function renderAccessDenied(error: unknown): boolean {
  return (
    error instanceof Error &&
    ["AccessDenied", "AccessDeniedException", "UnauthorizedOperation"].includes(error.name)
  );
}

type State = "pending" | "stopped" | "failed" | "unknown";

export class FargateRenderTransport {
  public constructor(private readonly client: Pick<ECSClient, "send">) {}

  /** The caller persists the identical plan before launch; never invent a second token after timeout. */
  public async start(plan: unknown, now = Date.now()): Promise<string> {
    const { config, reference, admittedAt } = launchSchema.parse(plan);
    const age = now - Date.parse(admittedAt);
    // RunTask tokens can expire one hour after a task stops. Treat unknown
    // launches outside a conservative window as reconcile-only.
    if (age < 0 || age >= renderLaunchWindowMs)
      throw new Error("Render launch is outside its retry window");
    const result = await this.client.send(
      new RunTaskCommand({
        cluster: config.cluster,
        taskDefinition: config.taskDefinition,
        launchType: "FARGATE",
        count: 1,
        clientToken: reference.attemptId,
        startedBy: reference.attemptId,
        enableExecuteCommand: false,
        networkConfiguration: {
          awsvpcConfiguration: {
            subnets: config.subnets,
            securityGroups: config.securityGroups,
            assignPublicIp: config.publicIp ? "ENABLED" : "DISABLED",
          },
        },
        overrides: {
          containerOverrides: [
            {
              name: config.container,
              command: [
                "node",
                "apps/api/dist/render-task/main.js",
                "--stored",
                reference.workspaceId,
                reference.runId,
                reference.attemptId,
                reference.inputChecksumSha256,
              ],
            },
          ],
        },
      }),
      { abortSignal: AbortSignal.timeout(8000) },
    );
    if (result.failures?.length || result.tasks?.length !== 1)
      throw new Error("ECS did not accept exactly one render task");
    return clusterTask(config.cluster, result.tasks[0]?.taskArn);
  }

  public async status(configInput: unknown, arnInput: unknown): Promise<State> {
    const config = fargateConfig.parse(configInput);
    const arn = clusterTask(config.cluster, arnInput);
    const result = await this.client.send(
      new DescribeTasksCommand({ cluster: config.cluster, tasks: [arn] }),
      { abortSignal: AbortSignal.timeout(8000) },
    );
    const task = result.tasks?.find((item) => item.taskArn === arn);
    if (!task?.lastStatus) return "unknown"; // Eventual consistency is not permission to relaunch.
    if (task.lastStatus !== "STOPPED") return "pending";
    const container = task.containers?.find((item) => item.name === config.container);
    return container?.exitCode === 0 ? "stopped" : "failed";
  }
  public async activeTasks(configInput: unknown, attemptId: string): Promise<string[]> {
    const config = fargateConfig.parse(configInput);
    const result = await this.client.send(
      new ListTasksCommand({
        cluster: config.cluster,
        startedBy: z.uuid().parse(attemptId),
        maxResults: 10,
      }),
      { abortSignal: AbortSignal.timeout(8000) },
    );
    if (result.nextToken && !result.taskArns?.length)
      throw new Error("ECS task discovery is incomplete");
    return (result.taskArns ?? []).map((arn) => clusterTask(config.cluster, arn));
  }

  public async stop(configInput: unknown, arnInput: unknown): Promise<void> {
    const config = fargateConfig.parse(configInput);
    const arn = clusterTask(config.cluster, arnInput);
    const result = await this.client.send(
      new StopTaskCommand({
        cluster: config.cluster,
        task: arn,
        reason: "ReelFurnace cancelled or expired render attempt",
      }),
      { abortSignal: AbortSignal.timeout(8000) },
    );
    if (result.task?.taskArn !== arn) throw new Error("ECS did not acknowledge the render stop");
  }
}

function clusterTask(cluster: string, input: unknown): string {
  const arn = fargateTaskArn.parse(input);
  if (!arn.startsWith(cluster.replace(":cluster/", ":task/") + "/"))
    throw new Error("Render task is not in its pinned ECS cluster");
  return arn;
}
