import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  StorageObjectNotFoundError,
  type DirectorCopy,
  type StoragePort,
} from "../asset/storage/storage.port.js";
import type { Database } from "../runs/runs.types.js";

/**
 * One operator-driven page after preview writers are drained. No unknown copy is
 * interpreted as a new receipt or removed, and a restart can repeat a page.
 */
export async function inventoryDirectorCopies(
  db: Database,
  storage: StoragePort,
  options: { workspaceId: string; after?: string; apply: boolean },
): Promise<{ matched: number; retained: number; next: string | null }> {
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
    retained += counts.retained;
  }
  return { matched, retained, next: attempts.length === limit ? attempts.at(-1)!.id : null };
}

async function inventoryAttempt(
  db: Database,
  list: NonNullable<StoragePort["listDirectorCopies"]>,
  identity: { workspaceId: string; attemptId: string },
  apply: boolean,
): Promise<{ matched: number; retained: number }> {
  const { workspaceId, attemptId } = identity;
  let matched = 0,
    retained = 0;
  const [events, projection, work] = await Promise.all([
    db.textAttemptEvidence.findMany({
      where: { ...identity, kind: { in: ["ARMED", "SUCCEEDED", "DIRECTOR_ENDED"] } },
      orderBy: { sequence: "asc" },
    }),
    db.textAttemptProjection.findUnique({ where: { workspaceId_attemptId: identity } }),
    db.textRecoveryWork.findUnique({ where: { workspaceId_attemptId: identity } }),
  ]);
  const armNonce = events.find((event) => event.kind === "ARMED")?.nonce;
  if (!z.uuid().safeParse(armNonce).success) return { matched: 0, retained: 0 };
  const seen = new Set([
    ...(work?.directorCollections ?? []),
    ...(work?.preparedDirectorCollections ?? []),
    ...(work?.directorCollectionCleanup ?? []),
  ]);
  const prefix = `runs/text-evidence/${attemptId}/${armNonce}/collections`;
  for await (const copy of list({ workspaceId, objectKey: prefix })) {
    const name = copy.objectKey.slice(prefix.length + 1, -5);
    if (
      copy.objectKey !== `${prefix}/${name}.json` ||
      !z.uuid().safeParse(name).success ||
      seen.has(name)
    ) {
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
    if (apply) await copy.retire();
    matched++;
  }
  return { matched, retained };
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
