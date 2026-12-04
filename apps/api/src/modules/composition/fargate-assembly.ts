import { ECSClient } from "@aws-sdk/client-ecs";
import {
  FargateRenderTransport,
  fargateConfig,
  renderLaunchWindowMs,
} from "../../render-task/fargate-render.js";
import {
  admitFargateRender,
  attachFargateRender,
  type RenderClaimScope,
} from "../../render-task/run-render-claim.js";
import {
  readRenderCompletion,
  storeRenderInput,
  taskReference,
} from "../../render-task/stored-render-task.js";
import type { StoragePort, StoragePutResult } from "../asset/storage/storage.port.js";
import { AssemblyInterrupted } from "../orchestration/video-run.handlers.js";
import type { RunsStore } from "../runs/runs.store.js";
import type { Context } from "../runs/runs.types.js";
import { LocalAssemblyFailure } from "./local-assembly-failure.js";

type Request = {
  store: RunsStore;
  storage: StoragePort;
  context: Context;
  scope: RenderClaimScope;
  task: unknown;
};

export function fargateSettings(env: NodeJS.ProcessEnv = process.env): {
  region: string;
  config: ReturnType<typeof fargateConfig.parse>;
} {
  const region = env.AWS_REGION?.trim();
  if (!region || env.RUN_QUEUE_BACKEND !== "outbox" || env.STORAGE_DRIVER !== "s3")
    throw new Error(
      "Fargate rendering requires AWS_REGION, outbox and private S3-compatible storage",
    );
  const config = fargateConfig.parse(JSON.parse(env.RENDER_FARGATE_CONFIG ?? "") as unknown);
  if ([config.cluster, config.taskDefinition].some((arn) => arn.split(":")[3] !== region))
    throw new Error("Render task deployment must match the configured region");
  return { region, config };
}

export async function fargateAssembly({
  store,
  storage,
  scope,
  context,
  task,
}: Request): Promise<StoragePutResult> {
  const settings = fargateSettings();
  const reference = taskReference.parse(scope);
  const ready = await readRenderCompletion(storage, reference);
  if (ready) return ready;
  const stopped = await store.db.runRenderTask.findFirst({
    where: {
      workspaceId: scope.workspaceId,
      runId: scope.runId,
      attemptId: scope.attemptId,
      inputChecksum: scope.inputChecksumSha256,
      adoptAfterExpiry: true,
      reapedAt: { not: null },
    },
  });
  if (stopped)
    throw new LocalAssemblyFailure(
      "LOCAL_RENDER_FAILED",
      "The expired render has no saved completion. Reconcile the original task before starting another render.",
    );
  const dispatch = await admitFargateRender(store, context, scope, settings);
  const remaining = renderLaunchWindowMs - (Date.now() - Date.parse(dispatch.admittedAt));
  if (remaining <= 0)
    throw new LocalAssemblyFailure(
      "LOCAL_RENDER_FAILED",
      "The render did not complete in time. Check the existing task before retrying.",
    );
  const client = new ECSClient({ region: dispatch.region, maxAttempts: 2 });
  const transport = new FargateRenderTransport(client);
  try {
    if (!dispatch.taskArn) {
      await storeRenderInput(storage, task);
      const arn = await retryNetwork(() =>
        transport.start({
          reference,
          config: dispatch.config,
          admittedAt: dispatch.admittedAt,
        }),
      );
      await attachFargateRender(store, context, scope, arn);
      throw new AssemblyInterrupted(15_000);
    }
    const status = await retryNetwork(() => transport.status(dispatch.config, dispatch.taskArn));
    if (status === "unknown" || status === "pending") throw new AssemblyInterrupted(15_000);
    const result = await readRenderCompletion(storage, reference);
    if (result) return result;
    throw new LocalAssemblyFailure(
      "LOCAL_RENDER_FAILED",
      "The render task stopped without an output.",
    );
  } finally {
    client.destroy();
  }
}

async function retryNetwork<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (
      error instanceof Error &&
      ["AccessDeniedException", "ClientException", "ValidationException"].includes(error.name)
    )
      throw new LocalAssemblyFailure(
        "LOCAL_RENDER_FAILED",
        "The render task was rejected. Check the render configuration.",
      );
    throw new AssemblyInterrupted(15_000);
  }
}
