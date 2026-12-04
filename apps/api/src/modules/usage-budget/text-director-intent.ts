import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { ConflictException } from "@nestjs/common";
import { z } from "zod";
import {
  currentTextSenderIdentity,
  proveLocalTextSenderExit,
  textSenderIdentity,
} from "./text-sender-identity.js";
import type { Context, Database, Step, Transaction } from "../runs/runs.types.js";
import { lockTextAttempt, readTextAttempt } from "./text-attempt-store.js";

const readerProcess = currentTextSenderIdentity();
const readerLocation = process.env.AWS_LAMBDA_LOG_STREAM_NAME || hostname();
const liveReads = new Set<string>();
export const directorReaderRecord = z.object({
  reader: textSenderIdentity.optional(),
  authorizedAt: z.iso.datetime().optional(),
  location: z.string().optional(),
  supervisedExit: z.literal(true).optional(),
});

export function stopDirectorReader(collectionId: string): void {
  liveReads.delete(collectionId);
}

export function directorReaderExited(collectionId: string, metadata: unknown): boolean {
  const row = z.record(z.string(), z.unknown()).safeParse(metadata);
  const identity = directorReaderRecord.safeParse(row.data?.[collectionId]).data;
  if (identity?.supervisedExit) return true;
  if (!identity?.reader) return false;
  if (identity.reader.incarnation === readerProcess.incarnation)
    return !liveReads.has(collectionId);
  try {
    proveLocalTextSenderExit(identity.reader);
    return true;
  } catch {
    return false;
  }
}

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
  liveReads.add(collectionId);
  await db
    .$transaction(async (tx) => {
      await requireCollectible(tx, workspaceId, step, nonce);
      const updated = await tx.$executeRaw`
      UPDATE text_recovery_work
      SET prepared_director_collections = array_remove(prepared_director_collections, ${collectionId}::uuid),
          director_collections = array_append(director_collections, ${collectionId}::uuid),
          director_reader_identities = director_reader_identities || jsonb_build_object(
            ${collectionId}::text, jsonb_build_object(
              'reader', ${JSON.stringify(readerProcess)}::jsonb,
              'location', ${readerLocation}::text,
              'authorizedAt', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            )
          ),
          token = gen_random_uuid()
      WHERE workspace_id = ${workspaceId}::uuid AND attempt_id = ${step.id}::uuid
        AND ${collectionId}::uuid = ANY(prepared_director_collections)
    `;
      if (updated !== 1)
        throw new ConflictException("Director collection was retired before reading");
    })
    .catch((error: unknown) => {
      stopDirectorReader(collectionId);
      throw error;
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
  cleanup = false,
): Promise<void> {
  await db.$executeRaw`
    UPDATE text_recovery_work
    SET director_collections = array_remove(director_collections, ${collectionId}::uuid),
        prepared_director_collections = array_remove(prepared_director_collections, ${collectionId}::uuid),
        director_reader_identities = director_reader_identities - ${collectionId}::text,
        director_collection_cleanup = CASE WHEN ${cleanup}
          THEN array_append(director_collection_cleanup, ${collectionId}::uuid)
          ELSE director_collection_cleanup END,
        token = gen_random_uuid()
    WHERE workspace_id = ${workspaceId}::uuid AND attempt_id = ${step.id}::uuid
      AND (${collectionId}::uuid = ANY(director_collections)
        OR ${collectionId}::uuid = ANY(prepared_director_collections))
  `;
}

export async function finishDirectorCopyCleanup(
  db: Database,
  { workspaceId }: Context,
  step: Step,
  collectionId: string,
): Promise<void> {
  await db.$executeRaw`
    UPDATE text_recovery_work
    SET director_collection_cleanup = array_remove(director_collection_cleanup, ${collectionId}::uuid),
        token = gen_random_uuid()
    WHERE workspace_id = ${workspaceId}::uuid AND attempt_id = ${step.id}::uuid
      AND ${collectionId}::uuid = ANY(director_collection_cleanup)
  `;
}

export class DirectorCollectionFenced extends ConflictException {
  public constructor() {
    super("Director collection is no longer authorized to record a result");
  }
}

export async function requireLiveDirectorWriter(
  tx: Transaction,
  { workspaceId }: Context,
  step: Step,
  id: string,
): Promise<void> {
  const [authorized] = await tx.$queryRaw<Array<{ found: boolean }>>`
    SELECT true AS found FROM text_recovery_work
    WHERE workspace_id = ${workspaceId}::uuid AND attempt_id = ${step.id}::uuid
      AND ${id}::uuid = ANY(director_collections)
      AND NOT coalesce((director_reader_identities -> ${id}::text ->> 'supervisedExit')::boolean, false)
    FOR UPDATE
  `;
  if (!authorized) throw new DirectorCollectionFenced();
}
