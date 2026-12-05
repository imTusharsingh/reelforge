import {
  DescribeTaskDefinitionCommand,
  DescribeTasksCommand,
  ListTasksCommand,
  RunTaskCommand,
  StopTaskCommand,
  type ECSClient,
} from "@aws-sdk/client-ecs";
import { z } from "zod";
import {
  fargateContainerName,
  fargateDefinitionArn,
  fargateTaskArn,
  referenceForWriter,
  renderTaskCommand,
  taskReference,
  writerDeclaration,
  type RenderWriterDeclaration,
} from "./render-task-protocol.js";

export { fargateTaskArn };

const arnBase = "arn:[a-z-]+:ecs:[a-z0-9-]+:[0-9]{12}:";
export const fargateConfig = z.strictObject({
  cluster: z.string().regex(new RegExp(`^${arnBase}cluster/[a-zA-Z0-9_-]+$`, "u")),
  taskDefinition: fargateDefinitionArn,
  container: fargateContainerName,
  writer: z.json().optional(),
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
/** Persisted plans with no recognized capability can still be inspected and stopped. */
export function renderWriterForConfig(config: {
  taskDefinition: string;
  container: string;
  writer?: unknown;
}): RenderWriterDeclaration | undefined {
  const writer = writerDeclaration.safeParse(config.writer).data;
  if (writer?.taskDefinition !== config.taskDefinition || writer.container !== config.container)
    return undefined;
  return writer;
}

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

  /** Call before persisting a new admission, never inside the journal transaction. */
  public async verifyWriter(
    input: unknown,
  ): Promise<z.infer<typeof fargateConfig> & { writer: RenderWriterDeclaration }> {
    const config = fargateConfig.parse(input);
    const writer = renderWriterForConfig(config);
    if (!writer)
      throw new Error("Fargate render writer declaration does not match the pinned task revision");
    const { taskDefinition } = await this.client.send(
      new DescribeTaskDefinitionCommand({ taskDefinition: config.taskDefinition }),
      { abortSignal: AbortSignal.timeout(8000) },
    );
    const targets = taskDefinition?.containerDefinitions?.filter(
      ({ name }) => name === writer.container,
    );
    const target = targets?.[0];
    if (
      !taskDefinition ||
      taskDefinition.taskDefinitionArn !== writer.taskDefinition ||
      taskDefinition.status !== "ACTIVE" ||
      targets?.length !== 1 ||
      !target ||
      target.image !== writer.image ||
      target.entryPoint?.length ||
      target.restartPolicy?.enabled ||
      target.environment?.some(({ name }) => name === "ECS_CONTAINER_METADATA_URI_V4") ||
      target.secrets?.some(({ name }) => name === "ECS_CONTAINER_METADATA_URI_V4")
    )
      throw new Error("Fargate task revision does not use the admitted immutable render writer");
    return { ...config, writer };
  }

  /** Replay only the already journaled config. Legacy plans retain their original exact RunTask bytes. */
  public async start(plan: unknown, now = Date.now()): Promise<string> {
    const { config, reference: savedReference, admittedAt } = launchSchema.parse(plan);
    const writer = renderWriterForConfig(config);
    if (config.writer !== undefined && !writer)
      throw new Error("Render launch has an unsupported writer declaration");
    const reference = referenceForWriter(savedReference, writer);
    if (savedReference.writer && savedReference.writer.fence !== reference.writer?.fence)
      throw new Error("Render launch does not match its admitted writer");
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
        ...(reference.writer ? { platformVersion: "1.4.0" } : {}),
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
              command: renderTaskCommand(reference),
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
    if (result.nextToken) throw new Error("ECS task discovery is incomplete");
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
