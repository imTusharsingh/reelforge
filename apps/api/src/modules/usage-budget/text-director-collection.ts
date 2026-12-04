import { ConflictException, NotFoundException } from "@nestjs/common";
import {
  StorageObjectAlreadyExistsError,
  StorageObjectNotFoundError,
} from "../asset/storage/storage.port.js";
import type { Context, Step } from "../runs/runs.types.js";
import type { MediaAccess } from "../scene-media/media-access.js";
import {
  applyTextObservation,
  ingestTextObservation,
  invalidObservation,
  observationSchema,
  reportSweepFailure,
  type TextObservation,
} from "./text-attempt-delivery.js";
import {
  authorizeDirectorCollection,
  directorReaderExited,
  DirectorCollectionFenced,
  finishDirectorCollection,
  finishDirectorCopyCleanup,
  startDirectorCollection,
  stopDirectorReader,
} from "./text-director-intent.js";

type Observer = (event: TextObservation) => Promise<boolean>;
type CollectionScope = { access: MediaAccess; context: Context; step: Step; nonce: string };
type ReaderEnd = "unwritten" | "unresolved" | "applied";
const seal = Buffer.from('{"directorReaderFenced":true}');
const directorSpoolKey = (step: Step, nonce: string, id: string): string =>
  `runs/text-evidence/${step.id}/${nonce}/collections/${id}.json`;

export async function withDirectorCollection<T>(
  access: MediaAccess,
  context: Context,
  step: Step,
  nonce: string,
  collect: (observe: Observer, authorizeRead: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const db = access.runs.store.db;
  const id = await startDirectorCollection(db, context, step, nonce);
  const progress: { end: ReaderEnd } = { end: "unwritten" };
  let authorized = false;
  const scope = { access, context, step, nonce };
  try {
    return await collect(
      async (event) => {
        if (event.kind === "DIRECTOR_UNREADABLE") {
          await ingestTextObservation(access, context, step, nonce, event);
          await applyTextObservation(access, context, step).catch(() => undefined);
          return true;
        }
        if (!authorized) throw new Error("Director read was not authorized");
        progress.end = "unresolved";
        progress.end = await capture(scope, id, event);
        return progress.end !== "unresolved";
      },
      async () => {
        await authorizeDirectorCollection(db, context, step, nonce, id);
        authorized = true;
      },
    );
  } finally {
    stopDirectorReader(id);
    if (progress.end !== "unresolved")
      await finish(scope, id, progress.end === "applied").catch((error: unknown) =>
        reportSweepFailure(step.id, error),
      );
  }
}

async function capture(
  scope: CollectionScope,
  id: string,
  event: TextObservation,
): Promise<ReaderEnd> {
  const { access, context, step, nonce } = scope;
  const key = directorSpoolKey(step, nonce, id);
  const bytes = Buffer.from(JSON.stringify(event));
  let backedUp = false;
  try {
    await access.artifacts.writeTextSpool(context, key, bytes, false, true);
    backedUp = true;
  } catch (error) {
    // A result or seal already won the slot. Never fall through to ingest this write.
    if (error instanceof StorageObjectAlreadyExistsError) return "unresolved";
    // A temporary storage outage must not discard the receipt if the journal can still
    // accept it. The exact durable authorization is checked in the ingest transaction.
  }
  try {
    await ingestTextObservation(access, context, step, nonce, event, id);
  } catch (error) {
    if (backedUp && (invalidObservation(error) || error instanceof NotFoundException)) {
      // Recovery owns the final comparison/quarantine if this reader lost authorization.
      if (error instanceof DirectorCollectionFenced) return "unresolved";
      await access.artifacts.quarantineTextSpool(context, key, bytes);
      await finish(scope, id, false);
      throw error;
    }
    return "unresolved";
  }
  try {
    await applyTextObservation(access, context, step);
    return "applied";
  } catch {
    return "unresolved";
  }
}

export async function recoverDirectorCollectionSpool(
  access: MediaAccess,
  context: Context,
  step: Step,
  nonce: string | null,
  work: {
    directorCollections: readonly string[];
    directorReaderIdentities: unknown;
    directorCollectionCleanup: readonly string[];
  },
): Promise<boolean> {
  if (!nonce)
    return Boolean(work.directorCollections.length || work.directorCollectionCleanup.length);
  const scope = { access, context, step, nonce };
  let pending = false;
  for (const id of work.directorCollections) {
    try {
      if (!(await recoverOne(scope, id, work.directorReaderIdentities))) pending = true;
    } catch (error) {
      reportSweepFailure(step.id, error);
      pending = true;
    }
  }
  for (const id of work.directorCollectionCleanup) {
    try {
      await cleanup(scope, id);
    } catch (error) {
      reportSweepFailure(step.id, error);
      pending = true;
    }
  }
  return pending;
}

async function recoverOne(scope: CollectionScope, id: string, readers: unknown): Promise<boolean> {
  const { access, context, step, nonce } = scope;
  const key = directorSpoolKey(step, nonce, id);
  let bytes = await read(scope, key);
  if (!bytes) {
    if (!directorReaderExited(id, readers)) return false;
    try {
      // A conditional fence and an already issued result PUT cannot both win.
      await access.artifacts.writeTextSpool(context, key, seal, false, true);
      bytes = seal;
    } catch (error) {
      if (!(error instanceof StorageObjectAlreadyExistsError)) throw error;
      bytes = await read(scope, key);
      if (!bytes) return false;
    }
  }
  if (bytes.equals(seal)) {
    await finish(scope, id, false);
    return true;
  }
  try {
    const event = observationSchema.parse(JSON.parse(bytes.toString("utf8")));
    if (event.kind !== "SUCCEEDED" && event.kind !== "DIRECTOR_ENDED")
      throw new ConflictException("Mismatched director collection evidence");
    await ingestTextObservation(access, context, step, nonce, event);
  } catch (error) {
    if (!invalidObservation(error)) throw error;
    await access.artifacts.quarantineTextSpool(context, key, bytes);
    await finish(scope, id, false);
    return true;
  }
  await applyTextObservation(access, context, step);
  await finish(scope, id, true);
  return true;
}

async function read({ access, context }: CollectionScope, key: string): Promise<Buffer | null> {
  return access.artifacts.readTextSpool(context, key).catch((error: unknown) => {
    if (error instanceof StorageObjectNotFoundError) return null;
    throw error;
  });
}

async function finish(scope: CollectionScope, id: string, applied: boolean): Promise<void> {
  const { access, context, step } = scope;
  await finishDirectorCollection(access.runs.store.db, context, step, id, applied);
  if (applied) await cleanup(scope, id);
}

async function cleanup(scope: CollectionScope, id: string): Promise<void> {
  const { access, context, step, nonce } = scope;
  const key = directorSpoolKey(step, nonce, id);
  let body = await read(scope, key);
  if (!body) {
    // The journal may have applied while the original object PUT had an ambiguous
    // transport error. Seal a missing slot before forgetting the cleanup intent.
    try {
      await access.artifacts.writeTextSpool(context, key, seal, false, true);
      body = seal;
    } catch (error) {
      if (!(error instanceof StorageObjectAlreadyExistsError)) throw error;
      body = await read(scope, key);
      if (!body) throw new Error("Director collection cleanup is still racing a writer");
    }
  }
  if (!body.equals(seal)) await access.artifacts.retireDirectorTextSpool(context, key);
  await finishDirectorCopyCleanup(access.runs.store.db, context, step, id);
}
