import { renderTaskSchema } from "../../render-task/render-task.js";
import { InvalidRenderOutput, readStagedRender } from "../../render-task/render-task-result.js";
import { ECSClient } from "@aws-sdk/client-ecs";
import {
  FargateRenderTransport,
  fargateConfig,
  renderAccessDenied,
  renderWriterForConfig,
  renderReconciliationWindowMs,
  renderLaunchWindowMs,
} from "../../render-task/fargate-render.js";
import {
  admitFargateRender,
  assertRenderLaunchAuthorized,
  sendAuthorizedRenderLaunch,
  dispatchSchema,
  attachFargateRender,
  parkFargateRender,
  renderTaskIdentity,
  type RenderClaimScope,
} from "../../render-task/run-render-claim.js";
import {
  readRenderCompletion,
  storeRenderInput,
  readStoppedRender,
  taskReference,
} from "../../render-task/stored-render-task.js";
import {
  referenceForWriter,
  retainedInputProtocol,
} from "../../render-task/render-task-protocol.js";
import type { StoragePort } from "../asset/storage/storage.port.js";
import { AssemblyInterrupted } from "../orchestration/video-run.handlers.js";
import type { RunsStore } from "../runs/runs.store.js";
import type { Context } from "../runs/runs.types.js";
import { RENDER_WRITER_UPGRADE_REQUIRED } from "../runs/run-render-stage.js";
import { LocalAssemblyFailure } from "./local-assembly-failure.js";

const inspectEveryMs = 15_000;
const reconcileEveryMs = 120_000;

type Request = {
  store: RunsStore;
  storage: StoragePort;
  context: Context;
  scope: RenderClaimScope;
  task: unknown;
  checkRenderStop: () => Promise<void>;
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

type Rendered = Awaited<ReturnType<typeof readStagedRender>>;

export async function fargateAssembly(request: Request): Promise<Rendered> {
  const { store, storage, scope, context } = request;
  if (scope.replacement) return inspectRender(request);
  const prior = await store.db.runRenderTask.findFirst({
    where: renderTaskIdentity(scope),
    select: { launch: true },
  });
  if (!prior) return inspectRender(request);
  const reference = referenceForWriter(
    scope,
    renderWriterForConfig(dispatchSchema.parse(prior.launch).config),
  );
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
  if (completion.receipt) {
    const result = await readStoppedRender(storage, reference, true).catch(() => null);
    if (result) return result.media;
    return parkFargateRender(store, context, scope);
  }
  if (expiring) {
    if (
      expiring.reconciliationBlockedAt ||
      expiring.cleanupBlockedAt ||
      expiredReconciliation(expiring.reapAfter.getTime())
    )
      return parkFargateRender(store, context, scope);
    throw new AssemblyInterrupted(reconcileEveryMs);
  }
  return inspectRender(request);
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

async function inspectRender({
  store,
  storage,
  scope,
  context,
  task,
  checkRenderStop,
}: Request): Promise<Rendered> {
  const dispatch = await admitFargateRender(store, context, scope, async () => {
    const verified = await verifyNewDeployment(task);
    await checkRenderStop();
    return verified;
  });
  const reference = referenceForWriter(scope, renderWriterForConfig(dispatch.config));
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
      assertRetainedInputWriter(task, reference.writer?.protocol);
      await verifyLegacyInputs(storage, scope, task);
      await storeRenderInput(storage, task, reference);
      await checkRenderStop();
      const arn = await dispatchAdmitted(store, context, scope, dispatch, transport, reference);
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
    return completionAfterStop(
      { store, context, scope, storage, checkRenderStop },
      reference,
      dispatch.taskArn,
    );
  } finally {
    client.destroy();
  }
}

async function verifyLegacyInputs(
  storage: StoragePort,
  scope: RenderClaimScope,
  input: unknown,
): Promise<void> {
  const { clips, narration, music } = renderTaskSchema.parse(input);
  for (const asset of [...clips.map(({ receipt }) => receipt), narration, music]) {
    if (!asset.objectKey.startsWith("runs/draft/")) continue;
    if (!storage.openObject) throw new Error("Cannot verify a legacy render input");
    const object = await storage.openObject({
      workspaceId: scope.workspaceId,
      objectKey: asset.objectKey,
    });
    await object.close();
  }
}

async function dispatchAdmitted(
  store: RunsStore,
  context: Context,
  scope: RenderClaimScope,
  dispatch: ReturnType<typeof dispatchSchema.parse>,
  transport: FargateRenderTransport,
  reference: ReturnType<typeof taskReference.parse>,
): Promise<string> {
  return retryNetwork(async () => {
    await assertRenderLaunchAuthorized(store, context, scope, dispatch);
    return sendAuthorizedRenderLaunch(store, context, scope, dispatch, () =>
      transport.start({ reference, config: dispatch.config, admittedAt: dispatch.admittedAt }),
    );
  }).catch((error: unknown) => {
    // This rejection cannot establish that a prior identical ECS delivery was never accepted.
    if (error instanceof LocalAssemblyFailure && error.code === "LOCAL_RENDER_FAILED")
      return parkFargateRender(store, context, scope);
    throw error;
  });
}

function expiredReconciliation(reapAfter: number): boolean {
  return Date.now() >= reapAfter + renderReconciliationWindowMs;
}

async function completionAfterStop(
  { store, context, scope, storage }: Omit<Request, "task">,
  reference: ReturnType<typeof taskReference.parse>,
  stoppedArn?: string,
): Promise<Rendered> {
  // Owner verification streams ranges; worker adoption materializes and hashes once.
  const result = await readStoppedRender(storage, reference, true).catch(() => null);
  if (result) return result.media;
  return parkFargateRender(store, context, scope, stoppedArn);
}

async function verifyNewDeployment(input: unknown): Promise<ReturnType<typeof fargateSettings>> {
  const settings = fargateSettings();
  const client = new ECSClient({ region: settings.region, maxAttempts: 2 });
  try {
    const config = await new FargateRenderTransport(client).verifyWriter(settings.config);
    assertRetainedInputWriter(input, config.writer?.protocol);
    return { ...settings, config };
  } finally {
    client.destroy();
  }
}

function assertRetainedInputWriter(input: unknown, writer: string | undefined): void {
  if (writer === retainedInputProtocol) return;
  const { clips, narration, music } = renderTaskSchema.parse(input);
  if (
    [...clips.map(({ receipt }) => receipt), narration, music].some((asset) =>
      asset.objectKey.startsWith("runs/render-input/"),
    )
  )
    throw new LocalAssemblyFailure(
      RENDER_WRITER_UPGRADE_REQUIRED,
      "The configured render image cannot read retained inputs. Deploy a handoff-v2 writer, then resume.",
    );
}

async function retryNetwork<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (error instanceof AssemblyInterrupted || error instanceof LocalAssemblyFailure) throw error;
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
