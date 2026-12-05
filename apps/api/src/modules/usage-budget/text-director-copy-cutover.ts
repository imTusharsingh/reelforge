import { isDeepStrictEqual } from "node:util";
import { wakeLateDirectorReceipt } from "./text-director-intent.js";
import { readDirectorCleanup, wakeDirectorCleanup } from "./text-director-cleanup-state.js";
import { z } from "zod";
import {
  StorageObjectNotFoundError,
  type DirectorCopy,
  type StoragePort,
} from "../asset/storage/storage.port.js";
import type { Database } from "../runs/runs.types.js";

type InventoryCounts = {
  matched: number;
  preparations?: number;
  cleanupRetries?: number;
  retained: number;
};

/**
 * One operator-driven page after preview writers are drained. No unknown copy is
 * interpreted as a new receipt or removed, and a restart can repeat a page.
 */
export async function inventoryDirectorCopies(
  db: Database,
  storage: StoragePort,
  options: { workspaceId: string; after?: string; apply: boolean },
): Promise<InventoryCounts & { next: string | null }> {
  const { workspaceId, after, apply } = options;
  if (!storage.listDirectorCopies) throw new Error("Storage has no director copy inventory");
  const limit = 50;
  const attempts = await db.videoRunStep.findMany({
    where: {
      workspaceId,
      key: "media:text:director",
      ...(after && { id: { gt: after } }),
      textEvidence: { some: { kind: "ARMED" } },
    },
    select: { id: true },
    orderBy: { id: "asc" },
    take: limit,
  });
  let preparations = 0;
  let cleanupRetries = 0;
  let matched = 0;
  let retained = 0;
  for (const { id: attemptId } of attempts) {
    const counts = await inventoryAttempt(
      db,
      storage.listDirectorCopies.bind(storage),
      {
        workspaceId,
        attemptId,
      },
      apply,
    );
    matched += counts.matched;
    preparations += counts.preparations ?? 0;
    cleanupRetries += counts.cleanupRetries ?? 0;
    retained += counts.retained;
  }
  return {
    matched,
    ...(preparations && { preparations }),
    ...(cleanupRetries && { cleanupRetries }),
    retained,
    next: attempts.length === limit ? attempts.at(-1)!.id : null,
  };
}

async function inventoryAttempt(
  db: Database,
  list: NonNullable<StoragePort["listDirectorCopies"]>,
  identity: { workspaceId: string; attemptId: string },
  apply: boolean,
): Promise<InventoryCounts> {
  const { workspaceId, attemptId } = identity;
  let matched = 0,
    retained = 0;
  const [events, projection] = await Promise.all([
    db.textAttemptEvidence.findMany({
      where: { ...identity, kind: { in: ["ARMED", "SUCCEEDED", "DIRECTOR_ENDED"] } },
      orderBy: { sequence: "asc" },
    }),
    db.textAttemptProjection.findUnique({ where: { workspaceId_attemptId: identity } }),
  ]);
  const armNonce = events.find((event) => event.kind === "ARMED")?.nonce;
  if (!armNonce || !z.uuid().safeParse(armNonce).success) return { matched: 0, retained: 0 };
  const prefix = `runs/text-evidence/${attemptId}/${armNonce}/collections`;
  for await (const copy of list({ workspaceId, objectKey: prefix })) {
    const name = copy.objectKey.slice(prefix.length + 1, -5);
    if (copy.objectKey !== `${prefix}/${name}.json` || !z.uuid().safeParse(name).success) {
      retained++;
      continue;
    }
    if (await trackedReader(db, identity, name)) {
      if (apply) await wakeLateDirectorReceipt(db, workspaceId, attemptId, name);
      retained++;
      continue;
    }
    const body = await readCopy(copy);
    if (body === undefined) continue;
    const applied = events.some(
      (event) =>
        event.nonce === armNonce &&
        (event.kind === "SUCCEEDED" || event.kind === "DIRECTOR_ENDED") &&
        event.sequence <= (projection?.appliedSequence ?? 0) &&
        isDeepStrictEqual(body, { kind: event.kind, data: event.data }),
    );
    if (!applied) {
      retained++;
      continue;
    }
    if (apply && !(await retireCopy(copy))) continue;
    matched++;
  }
  const controls = await inventoryControls(db, list, identity, armNonce, apply);
  const cleanupRetries = await inventoryParkedCleanup(db, identity, apply);
  return {
    ...controls,
    ...(cleanupRetries && { cleanupRetries }),
    matched: matched + controls.matched,
    retained: retained + controls.retained,
  };
}

async function inventoryParkedCleanup(
  db: Database,
  identity: { workspaceId: string; attemptId: string },
  apply: boolean,
): Promise<number> {
  const work = await db.textRecoveryWork.findUnique({
    where: { workspaceId_attemptId: identity },
    select: { directorCollectionCleanup: true, directorReaderIdentities: true },
  });
  let retries = 0;
  for (const id of work?.directorCollectionCleanup ?? []) {
    if (
      readDirectorCleanup(id, work?.directorReaderIdentities).parked &&
      (!apply || (await wakeDirectorCleanup(db, identity.workspaceId, identity.attemptId, id)))
    )
      retries++;
  }
  return retries;
}

async function readCopy(copy: DirectorCopy): Promise<unknown> {
  try {
    return JSON.parse((await copy.read()).toString("utf8")) as unknown;
  } catch (error) {
    if (error instanceof StorageObjectNotFoundError) return;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

async function retireCopy(copy: DirectorCopy): Promise<boolean> {
  try {
    await copy.retire();
    return true;
  } catch (error) {
    if (error instanceof StorageObjectNotFoundError) return false;
    throw error;
  }
}

async function inventoryControls(
  db: Database,
  list: NonNullable<StoragePort["listDirectorCopies"]>,
  identity: { workspaceId: string; attemptId: string },
  armNonce: string,
  apply: boolean,
): Promise<{ matched: number; preparations?: number; retained: number }> {
  const { workspaceId, attemptId } = identity;
  const prefix = `runs/text-evidence/${attemptId}/${armNonce}/collection-control`;
  let matched = 0,
    retained = 0;
  const preparations = new Set<string>();
  for await (const copy of list({ workspaceId, objectKey: prefix })) {
    const id = copy.objectKey.slice(prefix.length + 1, -5);
    if (copy.objectKey !== `${prefix}/${id}.json` || !z.uuid().safeParse(id).success) continue;
    const body = await copy.read().catch((error: unknown) => {
      if (error instanceof StorageObjectNotFoundError) return null;
      throw error;
    });
    if (!body) continue;
    const marker = body.toString("utf8");
    if (marker !== "unwritten" && marker !== "started") {
      retained++;
      continue;
    }
    const row = await db.textRecoveryWork.findUnique({
      where: { workspaceId_attemptId: identity },
    });
    if (row?.directorCollections.includes(id) || row?.directorCollectionCleanup.includes(id)) {
      retained++;
      continue;
    }
    if (row?.preparedDirectorCollections.includes(id)) {
      if (marker !== "unwritten") {
        retained++;
        continue;
      }
      if (apply) {
        const removed = await db.$executeRaw`
          UPDATE text_recovery_work SET prepared_director_collections = array_remove(prepared_director_collections, ${id}::uuid),
                 token = gen_random_uuid()
           WHERE workspace_id = ${workspaceId}::uuid AND attempt_id = ${attemptId}::uuid
             AND ${id}::uuid = ANY(prepared_director_collections)
             AND NOT (${id}::uuid = ANY(director_collections) OR ${id}::uuid = ANY(director_collection_cleanup))
        `;
        if (!removed) {
          retained++;
          continue;
        }
      }
      preparations.add(id);
    }
    if (!apply || (await retireCopy(copy))) matched++;
  }
  return { matched, retained, ...(preparations.size && { preparations: preparations.size }) };
}

function trackedReader(
  db: Database,
  identity: { workspaceId: string; attemptId: string },
  id: string,
): Promise<number> {
  return db.textRecoveryWork.count({
    where: {
      ...identity,
      OR: [
        { directorCollections: { has: id } },
        { preparedDirectorCollections: { has: id } },
        { directorCollectionCleanup: { has: id } },
      ],
    },
  });
}
