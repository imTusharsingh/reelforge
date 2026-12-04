import { randomUUID } from "node:crypto";
import { ConflictException } from "@nestjs/common";
import type { Context, Database, Step } from "../runs/runs.types.js";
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
    const current = await lockTextAttempt(tx, workspaceId, step.id);
    const state = await readTextAttempt(tx, current);
    if (
      state?.phase !== "SENT" ||
      state.armNonce !== nonce ||
      !state.directorAccepted ||
      state.googleId !== step.providerJobId ||
      current.providerJobId !== step.providerJobId
    )
      throw new ConflictException("Director collection no longer matches the held attempt");
    await tx.$executeRaw`
    INSERT INTO text_recovery_work (workspace_id, attempt_id, director_collections)
    VALUES (${workspaceId}::uuid, ${step.id}::uuid, ARRAY[${collectionId}::uuid])
    ON CONFLICT (workspace_id, attempt_id)
    DO UPDATE SET director_collections = text_recovery_work.director_collections || EXCLUDED.director_collections,
      token = EXCLUDED.token
    `;
  });
  return collectionId;
}

export async function finishDirectorCollection(
  db: Database,
  { workspaceId }: Context,
  step: Step,
  collectionId: string,
): Promise<void> {
  await db.$executeRaw`
    UPDATE text_recovery_work
    SET director_collections = array_remove(director_collections, ${collectionId}::uuid), token = gen_random_uuid()
    WHERE workspace_id = ${workspaceId}::uuid AND attempt_id = ${step.id}::uuid
      AND ${collectionId}::uuid = ANY(director_collections)
  `;
}
