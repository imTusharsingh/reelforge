import { renderAccessDenied, renderWriterForConfig } from "../../render-task/fargate-render.js";
import { RENDER_SHUTDOWN_CONFIRMED } from "../runs/run-render-stage.js";
import {
  ReceiptPublicationPending,
  readStoppedRender,
  arbitrateRenderReplacement,
} from "../../render-task/stored-render-task.js";
import type { MediaReceipt } from "@reelforge/contracts";
import { InvalidRenderOutput, readStagedRender } from "../../render-task/render-task-result.js";
import { transitionRenderTask } from "../../render-task/render-handoff.js";
import { referenceForWriter } from "../../render-task/render-task-protocol.js";
import { runRenderTask } from "../../render-task/render-task.js";
import {
  claimAssemblyRender,
  currentClaim,
  dispatchSchema,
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
  checkRenderStop: () => Promise<void>;
  inputs: Inputs;
  ordinals: number[];
};

export async function stagedAssembly(request: Request): Promise<{
  scope: RenderClaimScope;
  rendered: Result;
  assertInputs: (db: Scoped) => Promise<void>;
}> {
  const { context, run, store, storage, inputs, ordinals } = request;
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
  const replacement = await checkReplacement({ ...request, run: snapshot }, storage, stage.id);
  const claim = await claimAssemblyRender(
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
    replacement,
  );
  const rendered = await renderClaim(request, storage, claim, replacement);
  return { scope: claim.scope, rendered, assertInputs };
}

type ReplacementResult = {
  attemptId: string;
  decisionId: string;
  valid: boolean;
  closed: boolean;
  closingDecisionId?: string;
  rendered?: Result;
};

async function renderClaim(
  request: Request,
  storage: StoragePort,
  { scope, task, fargateAdmitted, fargateParked }: Awaited<ReturnType<typeof claimAssemblyRender>>,
  replacement: ReplacementResult | null,
): Promise<Result> {
  if (replacement?.rendered && replacement.attemptId === scope.attemptId)
    return replacement.rendered;
  const { store, context, renderer, checkRenderStop } = request;
  try {
    if (fargateAdmitted || process.env.RENDER_EXECUTOR === "fargate")
      return await fargateAssembly({ store, context, scope, task, storage, checkRenderStop });
    const receipt = await runRenderTask(task, renderer, storage).catch((error: unknown) => {
      throw localRenderFailure(error);
    });
    return await readStagedRender(storage, scope, receipt);
  } catch (error) {
    if (
      (error instanceof InvalidRenderOutput || error instanceof StorageObjectNotFoundError) &&
      (fargateParked || fargateAdmitted)
    )
      return parkFargateRender(store, context, scope);
    if (error instanceof InvalidRenderOutput)
      throw new LocalAssemblyFailure(
        "LOCAL_RENDER_FAILED",
        "The staged video failed verification and was not published.",
      );
    throw error;
  }
}

async function checkReplacement(
  { store, context, run, checkRenderStop }: Request,
  storage: StoragePort,
  stageId: string,
): Promise<ReplacementResult | null> {
  const grant = await store.db.runRenderTask.findFirst({
    where: {
      workspaceId: context.workspaceId,
      runId: run.id,
      stageId,
      replacementDecisionId: { not: null },
      replacementAuthorizedActorId: { not: null },
      reapedAt: { not: null },
      adoptAfterExpiry: false,
    },
    select: {
      attemptId: true,
      inputChecksum: true,
      replacementAuthorizedActorId: true,
      replacementDecisionId: true,
      verifyBeforeReplacement: true,
      legacyWritesClosed: true,
      launch: true,
    },
  });
  if (!grant?.replacementAuthorizedActorId || !grant.replacementDecisionId) return null;
  const { replacementAuthorizedActorId: actorId, replacementDecisionId: decisionId } = grant;
  const writer = renderWriterForConfig(dispatchSchema.parse(grant.launch).config);
  const reference = referenceForWriter(
    {
      workspaceId: context.workspaceId,
      runId: run.id,
      attemptId: grant.attemptId,
      inputChecksumSha256: grant.inputChecksum,
    },
    writer,
  );
  await checkRenderStop();
  const current = await store.get(context, run.id);
  if (current.revision !== run.revision) throw new AssemblyInterrupted(0);
  await currentClaim(store.scoped(context), current, { ...reference, stageId });
  const outcome = await arbitrateOriginal(
    storage,
    reference,
    decisionId,
    grant.verifyBeforeReplacement,
    grant.legacyWritesClosed,
    (id) => hadAuthorizedClose(store.scoped(context), run.id, stageId, grant.attemptId, id),
  );
  if (outcome) return outcome;
  return parkReplacement({ store, context, run }, { ...reference, stageId }, actorId, decisionId);
}

async function hadAuthorizedClose(
  db: Scoped,
  runId: string,
  stageId: string,
  attemptId: string,
  winningDecisionId: string,
): Promise<boolean> {
  return !!(await db.runEvent.findFirst({
    where: {
      runId,
      stepId: stageId,
      type: "resumed",
      AND: [
        { payload: { path: ["replacementOf"], equals: attemptId } },
        { payload: { path: ["decisionId"], equals: winningDecisionId } },
      ],
    },
    select: { id: true },
  }));
}

async function arbitrateOriginal(
  storage: StoragePort,
  reference: ReturnType<typeof referenceForWriter>,
  decisionId: string,
  verifyBeforeReplacement: boolean,
  writesClosed: boolean,
  wasAuthorized: (decisionId: string) => Promise<boolean>,
): Promise<ReplacementResult | null> {
  // Only an exact, persisted owner decision can arbitrate with the stopped writer.
  // Admission revalidates this same decision under the run lock after storage returns.
  for (let probe = 0; probe < 2; probe++) {
    try {
      const checked = { attemptId: reference.attemptId, decisionId };
      if (verifyBeforeReplacement) {
        const original = await readStoppedRender(storage, reference, writesClosed).catch(
          (error: unknown) => {
            if (writesClosed && error instanceof InvalidRenderOutput) return null;
            throw error;
          },
        );
        if (original) return { ...checked, valid: true, closed: false, rendered: original.media };
      }
      if (writesClosed) return { ...checked, valid: false, closed: true };
      if (!reference.writer) break;
      const winner = await arbitrateRenderReplacement(storage, reference, decisionId);
      if (winner.kind === "closed") {
        if (
          !winner.decisionId ||
          (winner.decisionId !== decisionId && !(await wasAuthorized(winner.decisionId)))
        )
          break;
        return { ...checked, valid: false, closed: true, closingDecisionId: winner.decisionId };
      }
      const original = verifyBeforeReplacement
        ? await readStoppedRender(storage, reference, true)
        : null;
      if (original) return { ...checked, valid: true, closed: false, rendered: original.media };
      // A publication winner, even one missing a receipt, cannot be treated as an empty slot.
      break;
    } catch (error) {
      if (renderAccessDenied(error) || error instanceof ReceiptPublicationPending) break;
    }
  }
  return null;
}

async function parkReplacement(
  { store, context, run }: Pick<Request, "store" | "context" | "run">,
  reference: RenderClaimScope,
  actorId: string,
  decisionId: string,
): Promise<never> {
  const { event } = await store.mutate(
    context,
    run.id,
    "render_shutdown_confirmed",
    async (db, current, tx) => {
      if (current.revision !== run.revision) throw new AssemblyInterrupted(0);
      await currentClaim(db, current, reference);
      const held = await transitionRenderTask(tx, reference, {
        type: "park-replacement",
        actorId,
        decisionId,
      });
      if (!held) throw new AssemblyInterrupted(0);
      await db.videoRun.updateMany({
        where: { id: run.id },
        data: { pauseReason: RENDER_SHUTDOWN_CONFIRMED },
      });
      return {
        value: null,
        payload: { reason: RENDER_SHUTDOWN_CONFIRMED, attemptId: reference.attemptId },
        stepId: reference.stageId,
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
