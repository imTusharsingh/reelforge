import { InvalidRenderOutput } from "../../render-task/render-task-result.js";
import { ECSClient } from "@aws-sdk/client-ecs";
import {
  FargateRenderTransport,
  fargateConfig,
  renderAccessDenied,
  renderReconciliationWindowMs,
  renderLaunchWindowMs,
} from "../../render-task/fargate-render.js";
import {
  admitFargateRender,
  attachFargateRender,
  parkFargateRender,
  renderTaskIdentity,
  type RenderClaimScope,
} from "../../render-task/run-render-claim.js";
import {
  readRenderCompletion,
  storeRenderInput,
  stoppedRenderReceipt,
  taskReference,
} from "../../render-task/stored-render-task.js";
import type { StoragePort, StoragePutResult } from "../asset/storage/storage.port.js";
import { AssemblyInterrupted } from "../orchestration/video-run.handlers.js";
import type { RunsStore } from "../runs/runs.store.js";
import type { Context } from "../runs/runs.types.js";
import { LocalAssemblyFailure } from "./local-assembly-failure.js";

const inspectEveryMs = 15_000;
const reconcileEveryMs = 120_000;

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

export async function fargateAssembly(request: Request): Promise<StoragePutResult> {
  const { store, storage, scope, context } = request;
  const reference = taskReference.parse(scope);
  if (scope.replacement) return inspectRender(request, reference);
  const completion = await readRenderCompletion(storage, reference).then(
    (receipt) => ({ receipt }),
    (error: unknown) => ({ error }),
  );
  // The reaper may record shutdown while the storage probe is in flight.
  const expiring = await expiredRenderJournal(store, scope);
  if (expiring?.reapedAt) return completionAfterStop(request, reference);
  if ("error" in completion) {
    if (
      expiring?.reconciliationBlockedAt ||
      expiring?.cleanupBlockedAt ||
      completion.error instanceof InvalidRenderOutput
    )
      return parkFargateRender(store, context, scope);
    throw completion.error;
  }
  if (completion.receipt) return completion.receipt;
  if (expiring) {
    if (
      expiring.reconciliationBlockedAt ||
      expiring.cleanupBlockedAt ||
      expiredReconciliation(expiring.reapAfter.getTime())
    )
      return parkFargateRender(store, context, scope);
    throw new AssemblyInterrupted(reconcileEveryMs);
  }
  return inspectRender(request, reference);
}

function expiredRenderJournal(
  store: RunsStore,
  scope: RenderClaimScope,
): Promise<{
  reapedAt: Date | null;
  reconciliationBlockedAt: Date | null;
  cleanupBlockedAt: Date | null;
  reapAfter: Date;
} | null> {
  return store.db.runRenderTask.findFirst({
    where: { ...renderTaskIdentity(scope), adoptAfterExpiry: true, stopRequestedAt: { not: null } },
    select: {
      reapedAt: true,
      reconciliationBlockedAt: true,
      cleanupBlockedAt: true,
      reapAfter: true,
    },
  });
}

async function inspectRender(
  { store, storage, scope, context, task }: Request,
  reference: ReturnType<typeof taskReference.parse>,
): Promise<StoragePutResult> {
  const dispatch = await admitFargateRender(store, context, scope, fargateSettings);
  // Expiry ends permission to launch, not permission to adopt an existing task.
  // Without an ARN, let the reaper resolve a possibly accepted launch before failing.
  const reapAfter = Date.parse(dispatch.admittedAt) + renderLaunchWindowMs;
  const expired = Date.now() >= reapAfter;
  if (!dispatch.taskArn && expired) {
    if (expiredReconciliation(reapAfter)) return parkFargateRender(store, context, scope);
    throw new AssemblyInterrupted(reconcileEveryMs);
  }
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
      throw new AssemblyInterrupted(inspectEveryMs);
    }
    const delay = expired ? reconcileEveryMs : inspectEveryMs;
    let status: Awaited<ReturnType<FargateRenderTransport["status"]>>;
    try {
      status = await transport.status(dispatch.config, dispatch.taskArn);
    } catch (error) {
      if (renderAccessDenied(error) || expiredReconciliation(reapAfter))
        return parkFargateRender(store, context, scope);
      throw new AssemblyInterrupted(delay);
    }
    if (status === "unknown" || status === "pending") {
      if (expiredReconciliation(reapAfter)) return parkFargateRender(store, context, scope);
      throw new AssemblyInterrupted(delay);
    }
    return completionAfterStop({ store, context, scope, storage }, reference, dispatch.taskArn);
  } finally {
    client.destroy();
  }
}

function expiredReconciliation(reapAfter: number): boolean {
  return Date.now() >= reapAfter + renderReconciliationWindowMs;
}

async function completionAfterStop(
  { store, context, scope, storage }: Omit<Request, "task">,
  reference: ReturnType<typeof taskReference.parse>,
  stoppedArn?: string,
): Promise<StoragePutResult> {
  // Re-read after shutdown. If storage is unavailable the owner can retry verification.
  const result = await (
    stoppedArn ? readRenderCompletion(storage, reference) : stoppedRenderReceipt(storage, reference)
  ).catch(() => null);
  if (result) return result;
  return parkFargateRender(store, context, scope, stoppedArn);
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
    throw new AssemblyInterrupted(inspectEveryMs);
  }
}
