import { randomUUID } from "node:crypto";
import { ConflictException } from "@nestjs/common";
import type { Context, Database, Step, Transaction } from "../runs/runs.types.js";
import { lockTextAttempt, readTextAttempt } from "./text-attempt-store.js";

/** A durable, independent token per read. No observer can clear another read's fallback signal. */
export async function startDirectorCollection(
  db: Database,
  { workspaceId }: Context,
  step: Step,
  nonce: string,
): Promise<string> {
  const collectionId = randomUUID();
  await db.$transaction(async (tx): Promise<void> => {
    await requireCollectible(tx, workspaceId, step, nonce);
    await tx.$executeRaw`
    INSERT INTO text_recovery_work (workspace_id, attempt_id, prepared_director_collections)
    VALUES (${workspaceId}::uuid, ${step.id}::uuid, ARRAY[${collectionId}::uuid])
    ON CONFLICT (workspace_id, attempt_id)
    DO UPDATE SET prepared_director_collections = text_recovery_work.prepared_director_collections || EXCLUDED.prepared_director_collections,
      token = EXCLUDED.token
    `;
  });
  return collectionId;
}

async function requireCollectible(
  tx: Transaction,
  workspaceId: string,
  step: Step,
  nonce: string,
): Promise<void> {
  const current = await lockTextAttempt(tx, workspaceId, step.id);
  const state = await readTextAttempt(tx, current);
  if (
    state?.phase !== "SENT" ||
    state.armNonce !== nonce ||
    !state.directorAccepted ||
    (state.directorEnded && state.directorEnded !== "unavailable") ||
    state.googleId !== step.providerJobId ||
    current.providerJobId !== step.providerJobId
  )
    throw new ConflictException("Director collection no longer matches the held attempt");
}

/** A read must fence itself before it can produce a fallback object. */
export async function authorizeDirectorCollection(
  db: Database,
  { workspaceId }: Context,
  step: Step,
  nonce: string,
  collectionId: string,
): Promise<void> {
  await db.$transaction(async (tx) => {
    await requireCollectible(tx, workspaceId, step, nonce);
    const updated = await tx.$executeRaw`
      UPDATE text_recovery_work
      SET prepared_director_collections = array_remove(prepared_director_collections, ${collectionId}::uuid),
          director_collections = array_append(director_collections, ${collectionId}::uuid),
          token = gen_random_uuid()
      WHERE workspace_id = ${workspaceId}::uuid AND attempt_id = ${step.id}::uuid
        AND ${collectionId}::uuid = ANY(prepared_director_collections)
    `;
    if (updated !== 1)
      throw new ConflictException("Director collection was retired before reading");
  });
}

export async function retirePreparedDirectorCollections(
  db: Database,
  { workspaceId }: Context,
  step: Step,
  nonce: string,
): Promise<void> {
  await db.$transaction(async (tx) => {
    const current = await lockTextAttempt(tx, workspaceId, step.id);
    const state = await readTextAttempt(tx, current);
    if (
      state?.armNonce !== nonce ||
      (!["SUCCEEDED", "OWNER_CONFIRMED"].includes(state.phase) &&
        (!state.directorEnded || state.directorEnded === "unavailable"))
    )
      return;
    await tx.$executeRaw`
      UPDATE text_recovery_work
      SET prepared_director_collections = '{}', token = gen_random_uuid()
      WHERE workspace_id = ${workspaceId}::uuid AND attempt_id = ${step.id}::uuid
        AND cardinality(prepared_director_collections) > 0
    `;
  });
}

export async function finishDirectorCollection(
  db: Database,
  { workspaceId }: Context,
  step: Step,
  collectionId: string,
): Promise<void> {
  await db.$executeRaw`
    UPDATE text_recovery_work
    SET director_collections = array_remove(director_collections, ${collectionId}::uuid),
        prepared_director_collections = array_remove(prepared_director_collections, ${collectionId}::uuid),
        token = gen_random_uuid()
    WHERE workspace_id = ${workspaceId}::uuid AND attempt_id = ${step.id}::uuid
      AND (${collectionId}::uuid = ANY(director_collections)
        OR ${collectionId}::uuid = ANY(prepared_director_collections))
  `;
}
