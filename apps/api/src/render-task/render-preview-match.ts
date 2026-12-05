import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@reelforge/database";
import type { z } from "zod";
import type { Transaction } from "../modules/runs/runs.types.js";
import { renderLaunchWindowMs, renderWriterForConfig } from "./fargate-render.js";
import { renderTaskIdentity } from "./render-handoff.js";
import { renderHandoffEffect } from "./render-handoff-policy.js";
import type { proofSchema } from "./render-preview-proof.js";
import {
  dispatchSchema,
  launchReplayFailedMessages,
  legacyRenderFailure,
} from "./render-task-journal.js";
import type { RenderClaimScope } from "./run-render-claim.js";

type VerifiedProof = z.infer<typeof proofSchema>;
type RunRenderTask = Prisma.RunRenderTaskGetPayload<object>;

export function assertProofMatches(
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
      : !!writer && proof.source !== "ecs-terminal-record") ||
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

export async function restoreAcceptanceOrigin(
  tx: Transaction,
  scope: RenderClaimScope,
): Promise<boolean> {
  const stage = await tx.videoRunStep.findFirst({
    where: {
      id: scope.stageId,
      workspaceId: scope.workspaceId,
      runId: scope.runId,
      state: "FAILED",
    },
    select: { error: true },
  });
  const parsed = legacyRenderFailure.safeParse(stage?.error);
  if (
    !parsed.success ||
    !launchReplayFailedMessages.some((message) => message === parsed.data.message)
  )
    return false;
  // Archived STOPPED proof is required by the caller. Restore only the origin
  // erased by the known failed-replay diagnostics, never an owner disposition.
  return !!(
    await tx.runRenderTask.updateMany({
      where: {
        ...renderTaskIdentity(scope),
        reapedAt: null,
        replacementAuthorizedActorId: null,
        legacyWritesClosed: false,
      },
      data: { adoptAfterExpiry: true },
    })
  ).count;
}
