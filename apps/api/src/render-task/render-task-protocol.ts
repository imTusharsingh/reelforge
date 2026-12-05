import { createHash } from "node:crypto";
import { z } from "zod";

const arnBase = "arn:[a-z-]+:ecs:[a-z0-9-]+:[0-9]{12}:";
export const fargateDefinitionArn = z
  .string()
  .regex(new RegExp(`^${arnBase}task-definition/[a-zA-Z0-9_-]+:[0-9]+$`, "u"));
export const fargateTaskArn = z.string().regex(new RegExp(`^${arnBase}task/[a-zA-Z0-9_/-]+$`, "u"));
export const fargateContainerName = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const checksum = z.string().regex(/^[a-f0-9]{64}$/u);
const baseReference = z.object({
  workspaceId: z.uuid(),
  runId: z.uuid(),
  attemptId: z.uuid(),
  inputChecksumSha256: checksum,
});

export const handoffProtocol = "handoff-v1";
export const handoffCommand = "--stored-handoff-v1";
export const retainedInputProtocol = "handoff-v2";
export const retainedInputCommand = "--stored-handoff-v2";
export const writerDeclaration = z.strictObject({
  protocol: z.enum([handoffProtocol, retainedInputProtocol]),
  taskDefinition: fargateDefinitionArn,
  container: fargateContainerName,
  image: z
    .string()
    .max(512)
    .regex(/^[A-Za-z0-9._:/-]+@sha256:[a-f0-9]{64}$/u),
});
export type RenderWriterDeclaration = z.infer<typeof writerDeclaration>;
const fencedWriter = writerDeclaration.extend({ fence: checksum });

function deriveFence(
  { workspaceId, runId, attemptId, inputChecksumSha256 }: z.infer<typeof baseReference>,
  { protocol, taskDefinition, container, image }: RenderWriterDeclaration,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        protocol,
        taskDefinition,
        container,
        image,
        workspaceId,
        runId,
        attemptId,
        inputChecksumSha256,
      ]),
    )
    .digest("hex");
}

export const taskReference = baseReference
  .extend({ writer: fencedWriter.optional() })
  .refine(
    (reference) =>
      !reference.writer || reference.writer.fence === deriveFence(reference, reference.writer),
    {
      message: "Render writer fence does not match its admitted identity",
    },
  );
export type RenderTaskReference = z.infer<typeof taskReference>;

export function referenceForWriter(input: unknown, declaredWriter?: unknown): RenderTaskReference {
  const reference = baseReference.parse(input);
  const writer = writerDeclaration.safeParse(declaredWriter).data;
  return taskReference.parse({
    ...reference,
    ...(writer ? { writer: { ...writer, fence: deriveFence(reference, writer) } } : {}),
  });
}

export function renderTaskCommand(reference: RenderTaskReference): string[] {
  const { workspaceId, runId, attemptId, inputChecksumSha256, writer } =
    taskReference.parse(reference);
  return [
    "node",
    "apps/api/dist/render-task/main.js",
    writer?.protocol === retainedInputProtocol
      ? retainedInputCommand
      : writer
        ? handoffCommand
        : "--stored",
    workspaceId,
    runId,
    attemptId,
    inputChecksumSha256,
    ...(writer ? [writer.taskDefinition, writer.container, writer.image, writer.fence] : []),
  ];
}

/** Do not silently downgrade a malformed fenced invocation to legacy stored mode. */
export function parseStoredRenderInvocation(argv: string[]): RenderTaskReference {
  const [
    command,
    workspaceId,
    runId,
    attemptId,
    inputChecksumSha256,
    taskDefinition,
    container,
    image,
    fence,
  ] = argv;
  const base = { workspaceId, runId, attemptId, inputChecksumSha256 };
  if (command === "--stored" && argv.length === 5) return taskReference.parse(base);
  if ((command !== handoffCommand && command !== retainedInputCommand) || argv.length !== 9)
    throw new Error("Unknown or malformed render writer invocation");
  return taskReference.parse({
    ...base,
    writer: {
      protocol: command === retainedInputCommand ? retainedInputProtocol : handoffProtocol,
      taskDefinition,
      container,
      image,
      fence,
    },
  });
}

const containerMetadata = z.object({ Name: z.string(), Image: z.string() });
const taskMetadata = z.object({
  TaskARN: fargateTaskArn,
  Family: z.string(),
  Revision: z.string(),
});

/** Metadata is local to this container, not an operator-supplied remote URL. */
export async function verifyRenderExecutor(
  reference: RenderTaskReference,
  metadataUri: string | undefined,
  request: typeof fetch = fetch,
): Promise<void> {
  if (!reference.writer) return;
  if (!metadataUri || !/^http:\/\/169\.254\.170\.2\/v4\/[A-Za-z0-9_-]+$/u.test(metadataUri))
    throw new Error("Render writer requires the ECS container metadata endpoint");
  const read = async (path: string): Promise<unknown> => {
    const response = await request(metadataUri + path, {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error("ECS render executor identity is unavailable");
    return (await response.json()) as unknown;
  };
  const [container, task] = await Promise.all([
    read("").then((body) => containerMetadata.parse(body)),
    read("/task").then((body) => taskMetadata.parse(body)),
  ]);
  const { container: name, image, taskDefinition } = reference.writer;
  const expectedDefinition = `${task.TaskARN.split(":task/")[0]}:task-definition/${task.Family}:${task.Revision}`;
  if (container.Name !== name || container.Image !== image || expectedDefinition !== taskDefinition)
    throw new Error("Running render container does not match its admitted writer");
}
