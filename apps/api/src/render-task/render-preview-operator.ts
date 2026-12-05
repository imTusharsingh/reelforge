import { renderHandoffEffect } from "./render-handoff-policy.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ConflictException } from "@nestjs/common";
import { Prisma } from "@reelforge/database";
import { z } from "zod";
import {
  RENDER_RECONCILIATION_REQUIRED,
  RENDER_SHUTDOWN_CONFIRMED,
} from "../modules/runs/run-render-stage.js";
import { json, type Database, type Run, type Transaction } from "../modules/runs/runs.types.js";
import { renderLaunchWindowMs, renderWriterForConfig } from "./fargate-render.js";
import { renderTaskIdentity, transitionRenderTask } from "./render-handoff.js";
import { nonDispatchProof, proofSchema, type NonDispatchProof } from "./render-preview-proof.js";
import type { RenderClaimScope } from "./run-render-claim.js";
import { dispatchSchema, legacyRenderFailure, stageInput } from "./render-task-journal.js";

type Stop = {
  taskArn: string;
  adoptAfterExpiry: boolean;
  verifyBeforeReplacement: boolean;
  writesClosed: boolean;
};
type VerifiedProof = z.infer<typeof proofSchema>;
type RunRenderTask = Prisma.RunRenderTaskGetPayload<object>;

function sameScope(scope: RenderClaimScope, run: Run): boolean {
  return (
    scope.workspaceId === run.workspaceId && scope.runId === run.id && run.state === "ASSEMBLING"
  );
}

async function exactJournal(
  tx: Transaction,
  run: Run,
  scope: RenderClaimScope,
  legacyFailure: boolean,
): Promise<RunRenderTask> {
  if (!sameScope(scope, run)) throw new ConflictException("Legacy render scope does not match");
  const stage = await tx.videoRunStep.findFirst({
    where: {
      workspaceId: scope.workspaceId,
      id: scope.stageId,
      runId: run.id,
      key: "ASSEMBLING",
      attempt: 1,
      state: legacyFailure ? "FAILED" : "RUNNING",
    },
    select: { input: true, error: true, finishedAt: true },
  });
  const claim = stageInput.safeParse(stage?.input).data?.standaloneRender;
  if (
    !claim?.dispatch ||
    claim.consumed ||
    claim.attemptId !== scope.attemptId ||
    claim.inputChecksumSha256 !== scope.inputChecksumSha256 ||
    (legacyFailure && (!stage?.finishedAt || !legacyRenderFailure.safeParse(stage.error).success))
  )
    throw new ConflictException("Exact stopped preview stage is not recoverable");
  const row = await tx.runRenderTask.findFirst({
    where: { ...renderTaskIdentity(scope), stopRequestedAt: { not: null } },
  });
  const { taskArn, ...admission } = claim.dispatch;
  if (!row || !isDeepStrictEqual(row.launch, admission) || (taskArn && taskArn !== row.taskArn))
    throw new ConflictException("Exact stopped preview launch is not available");
  return row;
}

/** T11: the caller holds the run lock and supplies exact positive termination evidence. */
export async function reopenLegacyRender(
  tx: Transaction,
  run: Run,
  scope: RenderClaimScope,
  proof: Stop,
): Promise<string> {
  if (run.pauseReason !== "LOCAL_RENDER_FAILED")
    throw new ConflictException("The original preview is no longer failed");
  const row = await exactJournal(tx, run, scope, true);
  if (row.taskArn !== proof.taskArn) throw new ConflictException("The original ECS task changed");
  return reopenStage(tx, run, scope, proof);
}

async function reopenStage(
  tx: Transaction,
  run: Run,
  scope: RenderClaimScope,
  proof: Stop,
): Promise<string> {
  if (!(await transitionRenderTask(tx, scope, { type: "legacy-proof", ...proof })))
    throw new ConflictException("The original render changed");
  const stage = await tx.videoRunStep.updateMany({
    where: {
      id: scope.stageId,
      workspaceId: scope.workspaceId,
      runId: scope.runId,
      key: "ASSEMBLING",
      attempt: 1,
      state: "FAILED",
    },
    data: { state: "RUNNING", finishedAt: null, error: Prisma.DbNull },
  });
  if (!stage.count) throw new ConflictException("The failed assembly changed");
  const reason = proof.adoptAfterExpiry
    ? RENDER_RECONCILIATION_REQUIRED
    : RENDER_SHUTDOWN_CONFIRMED;
  await tx.videoRun.updateMany({
    where: { id: run.id, workspaceId: run.workspaceId, pauseReason: "LOCAL_RENDER_FAILED" },
    data: { pauseReason: reason },
  });
  return reason;
}

/**
 * DBA boundary: confirm the archived ECS stop externally against the admitted ARN and
 * corroborate startedBy from trusted AWS records. A drain declaration additionally requires
 * independent evidence that the legacy writer can no longer complete any issued write.
 * This command makes no cloud calls and neither check releases a spending grant.
 */
export async function recordLegacyRenderProof(db: Database, input: unknown): Promise<void> {
  const proof = z.union([nonDispatchProof, proofSchema]).parse(input);
  await db.$transaction((tx): Promise<void> =>
    proof.source === "operator-legacy-non-dispatch" ||
    proof.source === "operator-render-non-dispatch"
      ? persistNonDispatch(tx, proof)
      : persistProof(tx, proof),
  );
}

async function persistNonDispatch(tx: Transaction, proof: NonDispatchProof): Promise<void> {
  const { workspaceId, runId, stageId, attemptId, inputChecksumSha256 } = proof;
  const scope = { workspaceId, runId, stageId, attemptId, inputChecksumSha256 };
  const now = await lockProofRun(tx, scope);
  const action =
    proof.source === "operator-legacy-non-dispatch"
      ? "render.legacy-non-dispatch-verified"
      : "render.non-dispatch-verified";
  const targetIds = { attemptId, stageId };
  const proofDigest = createHash("sha256").update(JSON.stringify(proof)).digest("hex");
  if (await replayMatches(tx, scope, action, targetIds, proofDigest)) return;
  const run = await tx.videoRun.findFirstOrThrow({ where: { id: runId, workspaceId } });
  if (run.pauseReason !== RENDER_RECONCILIATION_REQUIRED)
    throw new ConflictException("The original preview is not held for this proof");
  const row = await exactJournal(tx, run, scope, false);
  const launch = dispatchSchema.parse(row.launch);
  const observed = new Date(proof.observedAt);
  const writer = renderWriterForConfig(launch.config);
  if (
    row.taskArn ||
    (proof.source === "operator-render-non-dispatch"
      ? !writer || writer.image !== proof.image
      : !!writer) ||
    proof.admittedAt !== launch.admittedAt ||
    proof.cluster !== launch.config.cluster ||
    proof.taskDefinition !== launch.config.taskDefinition ||
    proof.startedBy !== attemptId ||
    proof.reference === proof.independentReference ||
    observed < row.reapAfter ||
    observed > now ||
    !(await transitionRenderTask(tx, scope, { type: "prove-no-dispatch", provedThrough: observed }))
  )
    throw new ConflictException("Non-dispatch proof does not match the exact expired admission");
  await tx.videoRun.updateMany({
    where: { id: runId, workspaceId, pauseReason: RENDER_RECONCILIATION_REQUIRED },
    data: { pauseReason: RENDER_SHUTDOWN_CONFIRMED },
  });
  await recordProofResult(tx, run, scope, RENDER_SHUTDOWN_CONFIRMED, false, true);
  await tx.auditEvent.create({
    data: {
      workspaceId,
      correlationId: runId,
      action,
      category: "OPERATION",
      outcome: "SUCCESS",
      targetIds: json(targetIds),
      metadata: json({
        proofDigest,
        actor: proof.actor,
        source: proof.source,
        reference: proof.reference,
        independentReference: proof.independentReference,
        evidenceSha256: proof.evidenceSha256,
        ...(proof.source === "operator-render-non-dispatch" && { image: proof.image }),
        observedAt: proof.observedAt,
      }),
    },
  });
}

function proofAction(proof: VerifiedProof): string {
  if (proof.source === "operator-publication-disposition")
    return "render.publication-disposition-verified";
  return proof.source === "operator-legacy-drain"
    ? "render.legacy-writes-drained"
    : "render.legacy-stop-verified";
}

async function persistProof(tx: Transaction, proof: VerifiedProof): Promise<void> {
  const scope = renderTaskIdentityForProof(proof);
  const proofDigest = createHash("sha256").update(JSON.stringify(proof)).digest("hex");
  const action = proofAction(proof);
  const targetIds = { attemptId: scope.attemptId, stageId: scope.stageId };
  const now = await lockProofRun(tx, scope);
  if (await replayMatches(tx, scope, action, targetIds, proofDigest)) return;
  const run = await tx.videoRun.findFirstOrThrow({
    where: { id: scope.runId, workspaceId: scope.workspaceId },
  });
  const failed = run.pauseReason === "LOCAL_RENDER_FAILED";
  if (
    !failed &&
    ![RENDER_RECONCILIATION_REQUIRED, RENDER_SHUTDOWN_CONFIRMED].includes(run.pauseReason ?? "")
  )
    throw new ConflictException("The original preview is not held for this proof");
  const row = await exactJournal(tx, run, scope, failed);
  assertProofMatches(row, proof, failed, now);
  if (
    row.taskArn === null &&
    !(await transitionRenderTask(tx, scope, { type: "discover-arn", taskArn: proof.taskArn }))
  )
    throw new ConflictException("The original render changed");
  const writesClosed = proof.source !== "ecs-terminal-record";
  const stop = {
    taskArn: proof.taskArn,
    adoptAfterExpiry: row.adoptAfterExpiry,
    verifyBeforeReplacement: row.verifyBeforeReplacement,
    writesClosed,
  };
  const reason = failed
    ? await reopenStage(tx, run, scope, stop)
    : writesClosed
      ? await recordDrain(tx, run, scope, stop)
      : await recordArchivedStop(tx, run, scope, proof.taskArn);
  await recordProofResult(tx, run, scope, reason, failed, writesClosed);
  await tx.auditEvent.create({
    data: {
      workspaceId: scope.workspaceId,
      correlationId: scope.runId,
      action,
      category: "OPERATION",
      outcome: "SUCCESS",
      targetIds: json(targetIds),
      metadata: proofMetadata(proof, proofDigest),
    },
  });
}

async function lockProofRun(tx: Transaction, scope: RenderClaimScope): Promise<Date> {
  const [locked] = await tx.$queryRaw<{ now: Date }[]>`
    SELECT statement_timestamp() AS now FROM video_runs
    WHERE id = ${scope.runId}::uuid AND workspace_id = ${scope.workspaceId}::uuid FOR UPDATE
  `;
  if (!locked) throw new ConflictException("Legacy render scope does not match");
  return locked.now;
}

async function replayMatches(
  tx: Transaction,
  scope: RenderClaimScope,
  action: string,
  targetIds: { attemptId: string; stageId: string },
  proofDigest: string,
): Promise<boolean> {
  const replay = await tx.auditEvent.findFirst({
    where: {
      workspaceId: scope.workspaceId,
      correlationId: scope.runId,
      action,
      targetIds: { equals: targetIds },
    },
    select: { metadata: true },
  });
  if (!replay) return false;
  if (
    z.object({ proofDigest: z.hash("sha256") }).safeParse(replay.metadata).data?.proofDigest ===
    proofDigest
  )
    return true;
  throw new ConflictException("Legacy render proof conflicts with the recorded proof");
}

function assertProofMatches(
  row: RunRenderTask,
  proof: VerifiedProof,
  failed: boolean,
  now: Date,
): void {
  const launch = dispatchSchema.parse(row.launch);
  const writer = renderWriterForConfig(launch.config);
  const isDisposition = proof.source === "operator-publication-disposition";
  const mismatched =
    (isDisposition
      ? !writer ||
        writer.image !== proof.image ||
        failed ||
        (proof.disposition === "revoked" && (row.adoptAfterExpiry || row.verifyBeforeReplacement))
      : !!writer && (failed || proof.source !== "ecs-terminal-record")) ||
    launch.admittedAt !== proof.admittedAt ||
    (row.taskArn === null
      ? row.dispatchAuthorized === false ||
        proof.source !== "ecs-terminal-record" ||
        now.getTime() < row.admittedAt.getTime() + renderLaunchWindowMs
      : row.taskArn !== proof.taskArn) ||
    proof.cluster !== launch.config.cluster ||
    proof.taskDefinition !== launch.config.taskDefinition ||
    proof.startedBy !== row.attemptId ||
    !proof.taskArn.startsWith(proof.cluster.replace(":cluster/", ":task/") + "/") ||
    Date.parse(proof.observedAt) < row.admittedAt.getTime() ||
    Date.parse(proof.observedAt) > now.getTime() ||
    (proof.source !== "ecs-terminal-record" &&
      (proof.reference === proof.drainReference ||
        Date.parse(proof.writesDrainedAt) < Date.parse(proof.observedAt) ||
        Date.parse(proof.writesDrainedAt) > now.getTime()));
  if (
    renderHandoffEffect({
      event: "historical-proof",
      exact: !mismatched,
      independentlyCorroborated: true,
    }) !== "record-proof"
  )
    throw new ConflictException(
      "Historical proof does not match the exact ECS admission or disposition",
    );
}

async function recordProofResult(
  tx: Transaction,
  run: Run,
  scope: RenderClaimScope,
  reason: string | null,
  failed: boolean,
  writesClosed: boolean,
): Promise<void> {
  const sequence = run.revision + 1;
  await tx.videoRun.updateMany({
    where: { id: scope.runId, workspaceId: scope.workspaceId, revision: run.revision },
    data: { revision: sequence },
  });
  await tx.runEvent.create({
    data: {
      workspaceId: scope.workspaceId,
      runId: scope.runId,
      stepId: scope.stageId,
      correlationId: run.correlationId,
      sequence,
      type: failed
        ? "render_preview_recovered"
        : writesClosed
          ? "render_writes_drained"
          : "render_original_stopped",
      payload: json({ reason, attemptId: scope.attemptId }),
    },
  });
}

function proofMetadata(proof: VerifiedProof, proofDigest: string): ReturnType<typeof json> {
  return json({
    proofDigest,
    actor: proof.actor,
    source: proof.source,
    reference: proof.reference,
    observedAt: proof.observedAt,
    ...(proof.source !== "ecs-terminal-record" && {
      drainReference: proof.drainReference,
      writesDrainedAt: proof.writesDrainedAt,
    }),
    ...(proof.source === "operator-publication-disposition" && {
      image: proof.image,
      disposition: proof.disposition,
      dispositionEvidenceSha256: proof.dispositionEvidenceSha256,
    }),
  });
}

function renderTaskIdentityForProof(proof: VerifiedProof): RenderClaimScope {
  const { workspaceId, runId, stageId, attemptId, inputChecksumSha256 } = proof;
  return { workspaceId, runId, stageId, attemptId, inputChecksumSha256 };
}

async function recordDrain(
  tx: Transaction,
  run: Run,
  scope: RenderClaimScope,
  stop: Stop,
): Promise<string | null> {
  if (!(await transitionRenderTask(tx, scope, { type: "legacy-proof", ...stop })))
    throw new ConflictException("The original render changed");
  return run.pauseReason;
}

async function recordArchivedStop(
  tx: Transaction,
  run: Run,
  scope: RenderClaimScope,
  taskArn: string,
): Promise<string | null> {
  if (!(await transitionRenderTask(tx, scope, { type: "observe-stop", taskArn })))
    throw new ConflictException("The original render changed");
  return run.pauseReason;
}
