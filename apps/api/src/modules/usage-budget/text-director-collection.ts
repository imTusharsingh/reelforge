import { setTimeout as delay } from "node:timers/promises";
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
  parkLateDirectorReceipt,
  readDirectorRecord,
  rotateDirectorWork,
  startDirectorCollection,
  stopDirectorReader,
} from "./text-director-intent.js";
import {
  initialDirectorCleanup,
  readDirectorCleanup,
  recordDirectorCleanupFailure,
  type DirectorCleanupDisposition,
  type DirectorCleanupState,
} from "./text-director-cleanup-state.js";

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
  let authorizationAttempted = false;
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
        authorizationAttempted = true;
        await authorizeDirectorCollection(db, context, step, nonce, id);
        authorized = true;
      },
    );
  } finally {
    stopDirectorReader(id);
    await finishRead(scope, id, progress.end, authorizationAttempted);
  }
}

async function finishRead(
  scope: CollectionScope,
  id: string,
  end: ReaderEnd,
  authorizationAttempted: boolean,
): Promise<void> {
  if (end === "unresolved") return;
  try {
    if (end === "unwritten") await finish(scope, id, false);
    else
      await attemptCleanup(
        scope,
        id,
        initialDirectorCleanup(end === "applied" ? "possible-result" : "control-only"),
      );
  } catch (error) {
    reportSweepFailure(scope.step.id, error);
    // A healthy API process can finish without the recovery worker seeing its memory.
    // This acknowledgment never shares the immutable result key.
    if (end === "unwritten" && authorizationAttempted)
      await writeControl(scope, id, "unwritten")
        .catch(() => writeControl(scope, id, "unwritten"))
        .catch((error: unknown) => {
          reportSweepFailure(scope.step.id, error);
          // Retain this completed, no-output read in its own process until the
          // exact token can be finalized, rather than relying on foreign exit proof.
          void retryUnwrittenFinalization(scope, id);
        });
  }
}

async function retryUnwrittenFinalization(scope: CollectionScope, id: string): Promise<void> {
  const { access, context, step } = scope;
  let waitMs = 1000;
  for (;;) {
    await delay(waitMs, undefined, { ref: false });
    try {
      // Either unacknowledged marker PUT could have committed. Queue its cleanup
      // in the same exact-token update; this reader never issued a result PUT.
      await finishDirectorCollection(access.runs.store.db, context, step, id, "control-only");
      return;
    } catch {
      waitMs = Math.min(60_000, waitMs * 2);
    }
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
  let resultIssued = false;
  try {
    // A dead process cannot send the result until this separate immutable write is known durable.
    await writeControl(scope, id, "started");
    resultIssued = true;
    await access.artifacts.writeTextSpool(context, key, bytes, false, true);
    backedUp = true;
  } catch (error) {
    if (resultIssued && error instanceof StorageObjectAlreadyExistsError) return "unresolved";
    // A temporary storage outage must not discard the receipt if the journal can still
    // accept it. The exact durable authorization is checked in the ingest transaction.
  }
  try {
    await ingestTextObservation(
      access,
      context,
      step,
      nonce,
      event,
      id,
      resultIssued ? "possible-result" : "control-only",
    );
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
    return resultIssued ? "applied" : "applied-without-copy";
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
  const readers = work.directorCollections.filter((id) => {
    const record = readDirectorRecord(id, work.directorReaderIdentities);
    return !record?.lateReceiptOnly || Boolean(record.retryAt);
  });
  const pending = await boundedDirectorWork(scope, readers, (id) =>
    recoverOne(scope, id, work.directorReaderIdentities),
  );
  const runnable = work.directorCollectionCleanup.filter(
    (id) => !readDirectorCleanup(id, work.directorReaderIdentities).parked,
  );
  const removing = await boundedDirectorWork(scope, runnable, (id) =>
    attemptCleanup(scope, id, readDirectorCleanup(id, work.directorReaderIdentities)),
  );
  return (
    pending ||
    removing ||
    readers.length !== work.directorCollections.length ||
    runnable.length !== work.directorCollectionCleanup.length
  );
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
  if (record?.lateReceiptOnly && (!record.retryAt || Date.parse(record.retryAt) > Date.now()))
    return false;
  // A negative read authorizes retirement only if the writer had already exited
  // before either object was read. A live writer may publish immediately afterwards.
  const exited = directorReaderExited(id, readers);
  const key = directorSpoolKey(step, nonce, id);
  const bytes = await read(scope, key);
  if (!bytes) {
    if (record?.lateReceiptOnly) {
      await parkLateDirectorReceipt(access.runs.store.db, context, step, id, record.retryAt!);
      return false;
    }
    const marker = await readControl(scope, id);
    if (
      marker === "unwritten" ||
      (exited && !marker && record?.writeProtocol === "independent-control")
    ) {
      await finish(scope, id, marker === "unwritten" ? "control-only" : false);
      return true;
    }
    if (exited) await deferDirectorReceipt(access.runs.store.db, context, step, id);
    return false;
  }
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
  await finish(scope, id, "possible-result");
  return true;
}

async function read({ access, context }: CollectionScope, key: string): Promise<Buffer | null> {
  return access.artifacts.readTextSpool(context, key).catch((error: unknown) => {
    if (error instanceof StorageObjectNotFoundError) return null;
    throw error;
  });
}

async function finish(
  scope: CollectionScope,
  id: string,
  disposition: DirectorCleanupDisposition | false,
): Promise<void> {
  const { access, context, step } = scope;
  await finishDirectorCollection(access.runs.store.db, context, step, id, disposition);
  if (disposition) await attemptCleanup(scope, id, initialDirectorCleanup(disposition));
}

async function attemptCleanup(
  scope: CollectionScope,
  id: string,
  state: DirectorCleanupState,
): Promise<boolean> {
  try {
    await cleanup(scope, id, state.disposition);
    return true;
  } catch (error) {
    const { access, context, step } = scope;
    reportSweepFailure(step.id, error);
    await recordDirectorCleanupFailure(access.runs.store.db, context, step, id, state, error);
    return false;
  }
}

async function cleanup(
  scope: CollectionScope,
  id: string,
  disposition: DirectorCleanupDisposition,
): Promise<void> {
  const { access, context, step, nonce } = scope;
  const marker = await readControl(scope, id);
  if (disposition === "possible-result")
    await retireOrSealResult(scope, directorSpoolKey(step, nonce, id), marker !== "unwritten");
  if (marker) await access.artifacts.retireDirectorTextSpool(context, controlKey(scope, id));
  // If a control PUT was unacknowledged and arrives later, inventory can still
  // retire that orphan marker. A control-only writer never sent a result PUT.
  await finishDirectorCopyCleanup(access.runs.store.db, context, step, id);
}

async function retireOrSealResult(
  scope: CollectionScope,
  key: string,
  sealMissing: boolean,
): Promise<void> {
  const { access, context } = scope;
  let body = await read(scope, key);
  if (!body && sealMissing) {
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
}
