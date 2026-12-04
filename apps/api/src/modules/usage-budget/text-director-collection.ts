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
  deferDirectorReceipt,
  directorReaderExited,
  DirectorCollectionFenced,
  finishDirectorCollection,
  finishDirectorCopyCleanup,
  readDirectorRecord,
  rotateDirectorWork,
  startDirectorCollection,
  stopDirectorReader,
} from "./text-director-intent.js";

type Observer = (event: TextObservation) => Promise<boolean>;
type CollectionScope = { access: MediaAccess; context: Context; step: Step; nonce: string };
type ReaderEnd = "unwritten" | "unresolved" | "applied" | "applied-without-copy";
type Control = "started" | "unwritten";
const foldedSeal = Buffer.from('{"directorReaderFenced":true}');
const directorSpoolKey = (step: Step, nonce: string, id: string): string =>
  `runs/text-evidence/${step.id}/${nonce}/collections/${id}.json`;
const controlKey = ({ step, nonce }: CollectionScope, id: string): string =>
  `runs/text-evidence/${step.id}/${nonce}/collection-control/${id}.json`;
const perQueueProbeLimit = 2;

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
    await finishRead(scope, id, progress.end, authorized);
  }
}

async function finishRead(
  scope: CollectionScope,
  id: string,
  end: ReaderEnd,
  authorized: boolean,
): Promise<void> {
  if (end === "unresolved") return;
  try {
    await finish(scope, id, end === "applied");
  } catch (error) {
    reportSweepFailure(scope.step.id, error);
    // A healthy API process can finish without the recovery worker seeing its memory.
    // This acknowledgment never shares the immutable result key.
    if (end === "unwritten" && authorized)
      await writeControl(scope, id, "unwritten")
        .catch(() => writeControl(scope, id, "unwritten"))
        .catch((error: unknown) => reportSweepFailure(scope.step.id, error));
  }
}

async function readControl(scope: CollectionScope, id: string): Promise<Control | undefined> {
  const body = await read(scope, controlKey(scope, id));
  if (!body) return undefined;
  const value = body.toString("utf8");
  if (value !== "started" && value !== "unwritten")
    throw new Error("Unrecognized director collection control record");
  return value;
}

async function writeControl(scope: CollectionScope, id: string, value: Control): Promise<void> {
  const { access, context } = scope;
  try {
    await access.artifacts.writeTextSpool(
      context,
      controlKey(scope, id),
      Buffer.from(value),
      false,
      true,
    );
  } catch (error) {
    if ((await readControl(scope, id)) !== value) throw error;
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
  let started = false;
  try {
    // A dead process cannot send the result until this separate immutable write is known durable.
    await writeControl(scope, id, "started");
    started = true;
    await access.artifacts.writeTextSpool(context, key, bytes, false, true);
    backedUp = true;
  } catch (error) {
    if (started && error instanceof StorageObjectAlreadyExistsError) return "unresolved";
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
    return started ? "applied" : "applied-without-copy";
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
  const pending = await boundedDirectorWork(scope, work.directorCollections, (id) =>
    recoverOne(scope, id, work.directorReaderIdentities),
  );
  const removing = await boundedDirectorWork(scope, work.directorCollectionCleanup, async (id) => {
    await cleanup(scope, id);
    return true;
  });
  return pending || removing;
}

async function boundedDirectorWork(
  scope: CollectionScope,
  ids: readonly string[],
  handle: (id: string) => Promise<boolean>,
): Promise<boolean> {
  const { access, context, step } = scope;
  let pending = ids.length > perQueueProbeLimit;
  for (const id of ids.slice(0, perQueueProbeLimit)) {
    try {
      if (await handle(id)) continue;
    } catch (error) {
      reportSweepFailure(step.id, error);
    }
    pending = true;
    await rotateDirectorWork(access.runs.store.db, context, step, id);
  }
  return pending;
}

async function recoverOne(scope: CollectionScope, id: string, readers: unknown): Promise<boolean> {
  const { access, context, step, nonce } = scope;
  const record = readDirectorRecord(id, readers);
  if (record?.retryAt && Date.parse(record.retryAt) > Date.now()) return false;
  const key = directorSpoolKey(step, nonce, id);
  const bytes = await read(scope, key);
  if (!bytes) return recoverMissingReceipt(scope, id, readers);
  if (bytes.equals(foldedSeal)) {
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

async function recoverMissingReceipt(
  scope: CollectionScope,
  id: string,
  readers: unknown,
): Promise<boolean> {
  const { access, context, step } = scope;
  const record = readDirectorRecord(id, readers);
  if (record?.lateReceiptOnly) {
    await deferDirectorReceipt(access.runs.store.db, context, step, id);
    return false;
  }
  const marker = await readControl(scope, id);
  if (marker === "unwritten") {
    await finish(scope, id, true); // Durable no-write acknowledgment; retire its control copy.
    return true;
  }
  if (!directorReaderExited(id, readers)) return false;
  if (!marker && record?.writeProtocol === "independent-control") {
    await finish(scope, id, false); // No writer could have issued a result PUT.
    return true;
  }
  // Exit is not proof an already issued object PUT was dropped. Permit terminal booking
  // without losing this watch; a late result will adjust the existing posting.
  await deferDirectorReceipt(access.runs.store.db, context, step, id);
  return false;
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
  const marker = await readControl(scope, id);
  let body = await read(scope, key);
  if (!body && marker !== "unwritten") {
    // Cleanup here follows durable ledger application. A duplicate PUT need not
    // survive, unlike one that races a reader's exit before journal application.
    try {
      await access.artifacts.writeTextSpool(context, key, foldedSeal, false, true);
      body = foldedSeal;
    } catch (error) {
      if (!(error instanceof StorageObjectAlreadyExistsError)) throw error;
      body = await read(scope, key);
      if (!body) throw new Error("Director collection cleanup is still racing a writer");
    }
  }
  if (body && !body.equals(foldedSeal))
    await access.artifacts.retireDirectorTextSpool(context, key);
  if (marker) await access.artifacts.retireDirectorTextSpool(context, controlKey(scope, id));
  await finishDirectorCopyCleanup(access.runs.store.db, context, step, id);
}
