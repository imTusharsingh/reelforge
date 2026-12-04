import { z } from "zod";
import type { Context, Step, Transaction } from "../runs/runs.types.js";
import type { MediaAccess } from "../scene-media/media-access.js";
import {
  applyTextObservation,
  importArmSpool,
  recoverDirectorCollectionSpool,
  reportSweepFailure,
} from "./text-attempt-delivery.js";
import { retirePreparedDirectorCollections } from "./text-director-intent.js";
import { foldTextAttempt } from "./text-attempt-fold.js";
import {
  appendTextEvidence,
  lockTextAttempt,
  readTextAttempt,
  type TextAttemptState,
} from "./text-attempt-store.js";
import { proveLocalTextSenderExit, textSenderIdentity } from "./text-sender-identity.js";

export const textRecoveryBatchSize = 20;

export async function recoverTextEvidence(
  access: MediaAccess,
  context: Context,
  archived = false,
): Promise<void> {
  const enabled = process.env.PAID_TEXT_V3_ENABLED === "1";
  await recoverPreparations(access, context, enabled);
  if (!enabled && !archived) return applyDisabledRefusals(access, context);
  const db = access.runs.store.db;
  const rows = await db.textRecoveryWork.findMany({
    where: {
      workspaceId: context.workspaceId,
      // Folding a live PREPARED sender could change its authorization revision.
      attempt: { textEvidence: { some: { kind: { in: ["ARMED", "NOT_DISPATCHED"] } } } },
    },
    include: { attempt: true },
    orderBy: [{ lastProbedAt: "asc" }, { attemptId: "asc" }],
    take: textRecoveryBatchSize,
  });
  for (const row of rows) {
    const where = { workspaceId: context.workspaceId, attemptId: row.attemptId, token: row.token };
    try {
      if (await processRecoveryWork(access, context, row)) {
        await db.textRecoveryWork.deleteMany({ where });
        continue;
      }
    } catch (error) {
      reportSweepFailure(row.attemptId, error);
    }
    // Deferred rows rotate to the tail, even across worker restarts. A new token stays due.
    await db.$executeRaw`UPDATE text_recovery_work SET last_probed_at = clock_timestamp()
      WHERE workspace_id = ${where.workspaceId}::uuid AND attempt_id = ${where.attemptId}::uuid
      AND token = ${where.token}::uuid`.catch((error: unknown) =>
      reportSweepFailure(row.attemptId, error),
    );
  }
}

async function applyDisabledRefusals(access: MediaAccess, context: Context): Promise<void> {
  const refused = await access.runs.store.db.videoRunStep.findMany({
    where: {
      workspaceId: context.workspaceId,
      state: "RUNNING",
      textEvidence: { some: { kind: "NOT_DISPATCHED" } },
    },
  });
  for (const step of refused)
    await applyTextObservation(access, context, step).catch((error: unknown) =>
      reportSweepFailure(step.id, error),
    );
}

async function processRecoveryWork(
  access: MediaAccess,
  context: Context,
  row: {
    attempt: Step;
    hasSpool: boolean;
    directorCollections: readonly string[];
    preparedDirectorCollections: readonly string[];
  },
): Promise<boolean> {
  const { attempt, directorCollections } = row;
  const state = await applyTextObservation(access, context, attempt);
  const pending = await recoverDirectorCollectionSpool(
    access,
    context,
    attempt,
    state,
    directorCollections,
  );
  const { armNonce } = state;
  const senderSpool =
    armNonce && !armNonce.startsWith("legacy:") && (row.hasSpool || awaitsSender(state))
      ? armNonce
      : null;
  if (senderSpool) await importArmSpool(access, context, attempt, senderSpool);
  const foldedEvidence = Boolean(senderSpool || directorCollections.length);
  if (foldedEvidence && awaitsSender(await applyTextObservation(access, context, attempt)))
    return false;
  if (row.preparedDirectorCollections.length) {
    if (armNonce)
      await retirePreparedDirectorCollections(access.runs.store.db, context, attempt, armNonce);
    return false; // Only a later pass with the fresh token can delete the work row.
  }
  return !pending;
}

function awaitsSender(state: TextAttemptState): boolean {
  if (!state.armNonce || state.phase === "NOT_DISPATCHED") return false;
  return (
    !state.senderRetired ||
    (!state.directorEnded && !["REJECTED", "SUCCEEDED", "OWNER_CONFIRMED"].includes(state.phase))
  );
}

async function recoverPreparations(
  access: MediaAccess,
  context: Context,
  closeOrphans: boolean,
): Promise<void> {
  const db = access.runs.store.db;
  const pending = await db.videoRunStep.findMany({
    where: {
      workspaceId: context.workspaceId,
      key: { startsWith: "media:text:" },
      state: "RUNNING",
      textEvidence: {
        some: { kind: "PREPARED" },
        none: { kind: "ARMED" },
      },
    },
  });
  for (const attempt of pending) {
    const { id } = attempt;
    await importArmSpool(access, context, attempt, "prepared", ["NOT_DISPATCHED"]).catch(
      (error: unknown) => reportSweepFailure(id, error),
    );
    // The disabled sweep below applies only proven refusals, including ones just imported.
    if (!closeOrphans) continue;
    await db
      .$transaction(async (tx) => {
        const step = await lockTextAttempt(tx, context.workspaceId, id);
        const current = await readTextAttempt(tx, step);
        if (current?.phase === "NOT_DISPATCHED") {
          await foldTextAttempt(tx, context, step.id);
          return;
        }
        if (current?.phase !== "PREPARED") return;
        if (!(await preparationIsOrphaned(tx, step))) return;
        await appendTextEvidence(tx, step, {
          kind: "NOT_DISPATCHED",
          eventKey: "recovery-close-prepared",
          data: { dispatchKey: step.idempotencyKey, source: "reconciler" },
        });
        await foldTextAttempt(tx, context, step.id);
      })
      .catch((error: unknown) => reportSweepFailure(id, error));
  }
}

async function preparationIsOrphaned(tx: Transaction, step: Step): Promise<boolean> {
  const prepared = await tx.textAttemptEvidence.findFirstOrThrow({
    where: { workspaceId: step.workspaceId, attemptId: step.id, kind: "PREPARED" },
  });
  const { expectedRevision, sender } = z
    .object({
      expectedRevision: z.int(),
      sender: textSenderIdentity.optional(),
    })
    .parse(prepared.data);
  const run = await tx.videoRun.findUniqueOrThrow({ where: { id: step.runId } });
  if (run.revision === expectedRevision) {
    if (!sender) return false;
    try {
      proveLocalTextSenderExit(sender);
    } catch {
      return false;
    }
  }
  return true;
}
