import { z } from "zod";
import type { Context, Database, Step, Transaction } from "../runs/runs.types.js";
import type { MediaAccess } from "../scene-media/media-access.js";
import {
  applyTextObservation,
  importArmSpool,
  reportSweepFailure,
} from "./text-attempt-delivery.js";
import { recoverDirectorCollectionSpool } from "./text-director-collection.js";
import { readDirectorRecord, retirePreparedDirectorCollections } from "./text-director-intent.js";
import { foldTextAttempt } from "./text-attempt-fold.js";
import {
  appendTextEvidence,
  lockTextAttempt,
  readTextAttempt,
  type TextAttemptState,
} from "./text-attempt-store.js";
import { proveLocalTextSenderExit, textSenderIdentity } from "./text-sender-identity.js";

export const textRecoveryBatchSize = 20;
export const preparedRecoveryBatchSize = 20;
const oldestFirst = [{ lastProbedAt: "asc" }, { attemptId: "asc" }] as const;
type WorkIdentity = { workspaceId: string; attemptId: string; token: string };

export async function recoverTextEvidence(
  access: MediaAccess,
  context: Context,
  archived: boolean,
): Promise<void> {
  await recoverPreparations(access, context, process.env.PAID_TEXT_V3_ENABLED === "1");
  // Settlement of existing attempts does not authorize new paid dispatch.
  const db = access.runs.store.db;
  const rows = await db.textRecoveryWork.findMany({
    where: {
      dormant: false,
      workspaceId: context.workspaceId,
      // Folding a live PREPARED sender could change its authorization revision.
      attempt: { textEvidence: { some: { kind: { in: ["ARMED", "NOT_DISPATCHED"] } } } },
    },
    include: { attempt: true },
    orderBy: [...oldestFirst],
    take: textRecoveryBatchSize,
  });
  for (const row of rows) {
    try {
      if (await processRecoveryWork(access, context, row, archived)) {
        await db.textRecoveryWork.deleteMany({ where: workIdentity(row) });
        continue;
      }
    } catch (error) {
      reportSweepFailure(row.attemptId, error);
    }
    await rotateDeferredWork(db, row);
  }
}

function workIdentity({ workspaceId, attemptId, token }: WorkIdentity): WorkIdentity {
  return { workspaceId, attemptId, token };
}

async function rotateDeferredWork(db: Database, row: WorkIdentity): Promise<void> {
  // Deferred rows rotate to the tail, even across worker restarts. A new token stays due.
  await db.$executeRaw`UPDATE text_recovery_work SET last_probed_at = clock_timestamp()
    WHERE workspace_id = ${row.workspaceId}::uuid AND attempt_id = ${row.attemptId}::uuid
    AND token = ${row.token}::uuid AND NOT dormant`.catch((error: unknown) =>
    reportSweepFailure(row.attemptId, error),
  );
}

type RecoveryRow = WorkIdentity & {
  attempt: Step;
  hasSpool: boolean;
  directorCollections: readonly string[];
  directorReaderIdentities: unknown;
  directorCollectionCleanup: readonly string[];
  preparedDirectorCollections: readonly string[];
};

async function processRecoveryWork(
  access: MediaAccess,
  context: Context,
  row: RecoveryRow,
  archived: boolean,
): Promise<boolean> {
  const { attempt } = row;
  const state = await applyTextObservation(access, context, attempt);
  const { armNonce } = state;
  const senderPending = await recoverSender(access, context, row, state);
  const canPark =
    !row.hasSpool &&
    !senderPending &&
    !row.preparedDirectorCollections.length &&
    !row.directorCollectionCleanup.length;
  if (
    canPark &&
    row.directorCollections.length &&
    row.directorCollections.every((id) => {
      const record = readDirectorRecord(id, row.directorReaderIdentities);
      return record?.lateReceiptOnly && !record.retryAt;
    })
  ) {
    await access.runs.store.db.textRecoveryWork.updateMany({
      where: workIdentity(row),
      data: { dormant: true },
    });
    return false;
  }
  const pending = await recoverDirectorCollectionSpool(
    access,
    context,
    attempt,
    armNonce,
    row,
    canPark ? row.token : undefined,
  );
  if (row.preparedDirectorCollections.length) {
    if (armNonce)
      await retirePreparedDirectorCollections(
        access.runs.store.db,
        context,
        attempt,
        armNonce,
        archived,
      );
    return false; // Only a later pass with the fresh token can delete the work row.
  }
  return !pending && !senderPending;
}

async function recoverSender(
  access: MediaAccess,
  context: Context,
  row: RecoveryRow,
  state: TextAttemptState,
): Promise<boolean> {
  const { armNonce } = state;
  const { attempt } = row;
  const senderSpool =
    armNonce && !armNonce.startsWith("legacy:") && (row.hasSpool || awaitsSender(state))
      ? armNonce
      : null;
  let senderPending = false;
  if (senderSpool) {
    const drained = await importArmSpool(access, context, attempt, senderSpool);
    const after = await applyTextObservation(access, context, attempt);
    senderPending = !drained || awaitsSender(after);
    if (row.hasSpool && !senderPending)
      await access.runs.store.db.textRecoveryWork.updateMany({
        where: workIdentity(row),
        data: { hasSpool: false },
      });
  }
  return senderPending;
}

function awaitsSender(state: TextAttemptState): boolean {
  if (!state.armNonce || state.phase === "NOT_DISPATCHED") return false;
  // Once an accepted director's POST sender retires, only a signaled GET can write new evidence.
  if (state.directorAccepted && state.senderRetired) return false;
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
  const pending = await db.textRecoveryWork.findMany({
    where: {
      dormant: false,
      workspaceId: context.workspaceId,
      attempt: {
        key: { startsWith: "media:text:" },
        state: "RUNNING",
        textEvidence: {
          some: { kind: "PREPARED" },
          none: { kind: { in: ["ARMED", "NOT_DISPATCHED"] } },
        },
      },
    },
    include: { attempt: true },
    orderBy: [...oldestFirst],
    take: preparedRecoveryBatchSize,
  });
  for (const row of pending) {
    const { attempt, attemptId } = row;
    await recoverPreparation(access, context, attempt, closeOrphans).catch((error: unknown) =>
      reportSweepFailure(attemptId, error),
    );
    await rotateDeferredWork(db, row);
  }
}

async function recoverPreparation(
  access: MediaAccess,
  context: Context,
  attempt: Step,
  closeOrphans: boolean,
): Promise<void> {
  await importArmSpool(access, context, attempt, "prepared", ["NOT_DISPATCHED"]);
  if (!closeOrphans) return; // The settlement lane handles proved refusals independently.
  await access.runs.store.db.$transaction(async (tx) => {
    const step = await lockTextAttempt(tx, context.workspaceId, attempt.id);
    const current = await readTextAttempt(tx, step);
    if (current?.phase === "NOT_DISPATCHED") return; // Already eligible for the settlement lane.
    if (current?.phase !== "PREPARED" || !(await preparationIsOrphaned(tx, step))) return;
    await appendTextEvidence(tx, step, {
      kind: "NOT_DISPATCHED",
      eventKey: "recovery-close-prepared",
      data: { dispatchKey: step.idempotencyKey, source: "reconciler" },
    });
    await foldTextAttempt(tx, context, step.id);
  });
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
