import { renderAccessDenied } from "../../render-task/fargate-render.js";
import { RENDER_SHUTDOWN_CONFIRMED } from "../runs/run-render-stage.js";
import {
  ReceiptPublicationPending,
  verifyStoppedRender,
} from "../../render-task/stored-render-task.js";
import type { MediaReceipt } from "@reelforge/contracts";
import { InvalidRenderOutput, readStagedRender } from "../../render-task/render-task-result.js";
import { runRenderTask } from "../../render-task/render-task.js";
import {
  claimAssemblyRender,
  currentClaim,
  parkFargateRender,
  type RenderClaimScope,
} from "../../render-task/run-render-claim.js";
import { StorageObjectNotFoundError, type StoragePort } from "../asset/storage/storage.port.js";
import {
  AssemblyInterrupted,
  RenderReconciliationParked,
} from "../orchestration/video-run.handlers.js";
import type { RunsStore } from "../runs/runs.store.js";
import type { Context, Run, Scoped } from "../runs/runs.types.js";
import { fargateAssembly } from "./fargate-assembly.js";
import { assemblyReceipts, selectedShotReceipts } from "./assembly-receipts.js";
import { LocalAssemblyFailure, localRenderFailure } from "./local-assembly-failure.js";
import type { MediaRenderer } from "./media-render.js";

type Inputs = Parameters<MediaRenderer["render"]>[0];
type Result = Awaited<ReturnType<MediaRenderer["render"]>>;
type Request = {
  store: RunsStore;
  context: Context;
  run: Run;
  renderer: MediaRenderer;
  storage: StoragePort | undefined;
  inputs: Inputs;
  ordinals: number[];
};

export async function stagedAssembly(request: Request): Promise<{
  scope: RenderClaimScope;
  rendered: Result;
  assertInputs: (db: Scoped) => Promise<void>;
}> {
  const { context, run, store, renderer, storage, inputs, ordinals } = request;
  if (!storage) throw new Error("Staged assembly requires shared media storage");
  const snapshot = await store.get(context, run.id);
  const db = store.scoped(context);
  const stage = await db.videoRunStep.findFirst({
    where: { runId: run.id, key: "ASSEMBLING", attempt: 1, state: "RUNNING" },
    select: { id: true },
  });
  if (!stage) throw new AssemblyInterrupted(null);
  const assertInputs = (db: Scoped): Promise<void> =>
    assertSavedInputs(db, run.id, ordinals, inputs);
  await assertInputs(db);
  const { scope, task, fargateAdmitted, fargateParked } = await claimAssemblyRender(
    store,
    context,
    snapshot,
    stage.id,
    {
      clips: inputs.clips.map((clip) => ({ ...clip, receipt: pinned(clip.receipt) })),
      narration: pinned(inputs.narration),
      music: pinned(inputs.music),
      transcript: inputs.transcript,
      language: inputs.language,
      pace: inputs.pace,
    },
    await checkReplacement({ ...request, run: snapshot }, storage, stage.id),
  );
  try {
    const result =
      fargateAdmitted || process.env.RENDER_EXECUTOR === "fargate"
        ? await fargateAssembly({ store, context, scope, task, storage })
        : await runRenderTask(task, renderer, storage).catch((error: unknown) => {
            throw localRenderFailure(error);
          });
    const rendered = await readStagedRender(storage, scope, result).catch((error: unknown) => {
      if (
        fargateParked ||
        (fargateAdmitted &&
          (error instanceof InvalidRenderOutput || error instanceof StorageObjectNotFoundError))
      )
        return parkFargateRender(store, context, scope);
      throw error;
    });
    return { scope, rendered, assertInputs };
  } catch (error) {
    if (error instanceof InvalidRenderOutput)
      throw new LocalAssemblyFailure(
        "LOCAL_RENDER_FAILED",
        "The staged video failed verification and was not published.",
      );
    throw error;
  }
}

async function checkReplacement(
  { store, context, run }: Request,
  storage: StoragePort,
  stageId: string,
): Promise<{ attemptId: string; valid: boolean } | null> {
  const referenceIdentity = {
    workspaceId: context.workspaceId,
    runId: run.id,
    stageId,
    verifyBeforeReplacement: true,
    replacementAuthorizedActorId: { not: null },
    reapedAt: { not: null },
    adoptAfterExpiry: false,
  };
  const grant = await store.db.runRenderTask.findFirst({
    where: referenceIdentity,
    select: { attemptId: true, inputChecksum: true, replacementAuthorizedActorId: true },
  });
  if (!grant) return null;
  const reference = {
    workspaceId: context.workspaceId,
    runId: run.id,
    attemptId: grant.attemptId,
    inputChecksumSha256: grant.inputChecksum,
  };
  for (let probe = 0; probe < 2; probe++) {
    try {
      return { attemptId: grant.attemptId, valid: await verifyStoppedRender(storage, reference) };
    } catch (error) {
      if (renderAccessDenied(error) || error instanceof ReceiptPublicationPending) break;
    }
  }
  const { event } = await store.mutate(
    context,
    run.id,
    "render_shutdown_confirmed",
    async (db, current, tx) => {
      if (current.revision !== run.revision) throw new AssemblyInterrupted(0);
      await currentClaim(db, current, { ...reference, stageId });
      const held = await tx.runRenderTask.updateMany({
        where: { ...referenceIdentity, ...grant },
        data: { replacementAuthorizedActorId: null },
      });
      if (!held.count) throw new AssemblyInterrupted(0);
      await db.videoRun.updateMany({
        where: { id: run.id },
        data: { pauseReason: RENDER_SHUTDOWN_CONFIRMED },
      });
      return {
        value: null,
        payload: { reason: RENDER_SHUTDOWN_CONFIRMED, attemptId: grant.attemptId },
        stepId: stageId,
      };
    },
  );
  throw new RenderReconciliationParked(event);
}

function pinned(receipt: MediaReceipt): Pick<MediaReceipt, "objectKey" | "checksumSha256"> {
  return { objectKey: receipt.objectKey, checksumSha256: receipt.checksumSha256 };
}

async function assertSavedInputs(
  db: Scoped,
  runId: string,
  ordinals: number[],
  inputs: Inputs,
): Promise<void> {
  const shots = await selectedShotReceipts(db, runId, ordinals);
  const audio = await assemblyReceipts(db, runId);
  const same = (saved: MediaReceipt | undefined, expected: MediaReceipt): boolean =>
    saved?.providerJobId === expected.providerJobId &&
    saved?.objectKey === expected.objectKey &&
    saved.checksumSha256 === expected.checksumSha256;
  if (
    shots.length !== inputs.clips.length ||
    shots.some((shot, i) => !same(shot, inputs.clips[i]!.receipt)) ||
    !same(
      audio.findLast((item) => item.key === inputs.narration.key),
      inputs.narration,
    ) ||
    !same(
      audio.findLast((item) => item.key === inputs.music.key),
      inputs.music,
    )
  )
    throw new AssemblyInterrupted(0);
}
