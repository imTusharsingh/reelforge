import { optionalJson, readSmallJson } from "./render-control-storage.js";
import { renderHandoffEffect } from "./render-handoff-policy.js";
import { z } from "zod";
import { sha256Hex } from "../modules/asset/storage/checksum.js";
import {
  StorageObjectNotFoundError,
  type StoragePort,
  type StoragePutResult,
} from "../modules/asset/storage/storage.port.js";
import type { MediaRenderer } from "../modules/composition/media-render.js";
import {
  InvalidRenderOutput,
  maxRenderReceiptBytes,
  parseRenderJson,
  parseScopedRenderManifest,
  readRenderManifest,
  readRenderReceiptBytes,
  readStagedRenderMedia,
  stagingKey,
  renderControlKey as key,
  scopeDirectory,
  verifyStagedRenderMedia,
  type StagedRenderManifest,
  type StagedRenderMedia,
} from "./render-task-result.js";
import { taskReference } from "./render-task-protocol.js";
import {
  renderTaskChecksum,
  renderTaskSchema,
  runRenderTask,
  writeImmutableRenderObject,
} from "./render-task.js";

export { taskReference };

const checksumSha256 = z.string().regex(/^[a-f0-9]{64}$/u);
type Reference = z.infer<typeof taskReference>;
type Reader = Pick<StoragePort, "openObject" | "listRenderReceipts">;
type StoredWriter = Reader & Pick<StoragePort, "putObject">;
export type RenderCandidate = { receipt: StoragePutResult; manifest: StagedRenderManifest };
const pointer = z.strictObject({
  objectKey: z.string().max(200),
  checksumSha256,
  byteSize: z.int().positive().max(maxRenderReceiptBytes),
});
const maxTaskBytes = 64 * 1024;

export async function storeRenderInput(
  storage: StoredWriter,
  input: unknown,
  inputReference?: Reference,
): Promise<Reference> {
  const task = renderTaskSchema.parse(input);
  const identity = taskReference.parse({ ...task, inputChecksumSha256: renderTaskChecksum(task) });
  const reference = inputReference ? taskReference.parse(inputReference) : identity;
  if (
    reference.workspaceId !== identity.workspaceId ||
    reference.runId !== identity.runId ||
    reference.attemptId !== identity.attemptId ||
    reference.inputChecksumSha256 !== identity.inputChecksumSha256
  )
    throw new Error("Stored render input does not match the admitted task");

  const body = Buffer.from(JSON.stringify(task));
  if (body.length > maxTaskBytes) throw new Error("Render manifest is too large");
  await writeImmutableRenderObject(
    storage,
    reference.workspaceId,
    key(reference, "input"),
    body,
    "application/json",
  );
  return reference;
}

export async function readRenderCompletion(
  storage: Reader,
  input: unknown,
): Promise<StoragePutResult | null> {
  const reference = taskReference.parse(input);
  const bytes = await optionalJson(storage, reference, "completion", 4096);
  if (!bytes) return null;
  const saved = parseRenderJson(pointer, bytes);
  if (saved.objectKey !== stagingKey(reference.runId, reference.attemptId, saved.checksumSha256))
    throw new InvalidRenderOutput("Stored render completion points outside its attempt");
  return saved;
}

export async function verifyStoppedRender(
  storage: StoragePort,
  reference: Reference,
  allowPendingBackup = false,
  requirePrimary = false,
): Promise<boolean> {
  const { candidate, primary } = await inspectStoredReceipt(storage, reference, allowPendingBackup);
  return (
    !!candidate &&
    (!requirePrimary ||
      (!!primary &&
        primary !== "damaged" &&
        primary.checksumSha256 === candidate.receipt.checksumSha256))
  );
}

/** Owner verification is read-only, and never materializes either media payload in memory. */
export async function stoppedRenderReceipt(
  storage: Reader,
  reference: Reference,
  allowPendingBackup = false,
): Promise<RenderCandidate | null> {
  const observed = await inspectStoredReceipt(storage, reference, allowPendingBackup);
  return observed.candidate;
}

function inspectStoredReceipt(
  storage: Reader,
  reference: Reference,
  allowPendingBackup: boolean,
): Promise<ReceiptObservation<RenderCandidate>> {
  const verified = new Map<string, Promise<void>>();
  return discoverStoppedRender(storage, reference, allowPendingBackup, async (candidate) => {
    await verifyStagedRenderMedia(storage, reference, candidate.manifest, verified);
    return candidate;
  });
}

/** Worker uses the same discovery but carries the already verified bytes into adoption. */
export async function readStoppedRender(
  storage: StoragePort,
  reference: Reference,
  allowPendingBackup = true,
): Promise<{ candidate: RenderCandidate; media: StagedRenderMedia } | null> {
  const verified = new Map<string, Promise<Buffer>>();
  return (
    await discoverStoppedRender(storage, reference, allowPendingBackup, async (candidate) => ({
      candidate,
      media: await readStagedRenderMedia(storage, reference, candidate.manifest, verified),
    }))
  ).candidate;
}

type ReceiptObservation<T> = {
  candidate: T | null;
  primary: StoragePutResult | "damaged" | null;
  publication: Publication | "damaged" | null;
};

async function discoverStoppedRender<T>(
  storage: Reader,
  input: Reference,
  allowPendingBackup: boolean,
  verify: (candidate: RenderCandidate) => Promise<T>,
): Promise<ReceiptObservation<T>> {
  const reference = taskReference.parse(input);
  const verified = new Map<string, T>();
  const verifiedMedia = new Set<string>();
  async function consider(
    receipt: StoragePutResult,
    manifest?: StagedRenderManifest,
  ): Promise<void> {
    if (verified.has(receipt.checksumSha256)) return;
    try {
      const parsed = manifest ?? (await readRenderManifest(storage, reference, receipt));
      verified.set(receipt.checksumSha256, await verify({ receipt, manifest: parsed }));
      verifiedMedia.add(parsed.video.objectKey);
      verifiedMedia.add(parsed.cover.objectKey);
    } catch (error) {
      if (!(error instanceof InvalidRenderOutput || error instanceof StorageObjectNotFoundError))
        throw error;
    }
    if (verified.size > 1)
      throw new Error("Multiple verified render receipts require reconciliation");
  }

  const primary = await readableControl(readRenderCompletion(storage, reference));
  if (primary && primary !== "damaged") await consider(primary);

  if (!storage.listRenderReceipts) throw new Error("Render receipt inventory is unavailable");
  const directory = { workspaceId: reference.workspaceId, objectKey: scopeDirectory(reference) };
  for await (const receipt of storage.listRenderReceipts(directory, maxRenderReceiptBytes)) {
    if (!verifiedMedia.has(receipt.objectKey)) await consider(receipt);
  }

  const publication = await readableControl(readPublication(storage, reference));
  let pending = false;
  if (
    publication !== "damaged" &&
    publication?.kind === "published" &&
    !verified.has(publication.receipt.checksumSha256)
  ) {
    const { receipt, manifest } = publication;
    let missingReceipt = false;
    try {
      await consider(receipt, await readRenderManifest(storage, reference, receipt));
    } catch (error) {
      if (error instanceof StorageObjectNotFoundError) missingReceipt = true;
      else if (!(error instanceof InvalidRenderOutput)) throw error;
    }
    // The checked backup does not depend on the keyed copy. A definitive
    // corrupt copy is different from one whose PUT may still be in flight.
    await consider(receipt, manifest);
    pending = missingReceipt && verified.has(receipt.checksumSha256);
  }
  if (!allowPendingBackup && pending) throw new ReceiptPublicationPending();
  return { candidate: verified.values().next().value ?? null, primary, publication };
}

export class ReceiptPublicationPending extends Error {}

type Publication =
  | { kind: "closed"; decisionId: string | null }
  | { kind: "published"; receipt: StoragePutResult; manifest: StagedRenderManifest; body: Buffer };

const legacyClosed = Buffer.from("closed");
const closedPublication = z.strictObject({ state: z.literal("closed"), decisionId: z.uuid() });
const publishedEnvelope = z.strictObject({ checksumSha256, receipt: z.string() });
const publicationEnvelope = z.union([closedPublication, publishedEnvelope]);

function publicationFromBytes(reference: Reference, bytes: Buffer): Publication {
  if (!reference.writer && bytes.equals(legacyClosed)) return { kind: "closed", decisionId: null };
  const envelope = parseRenderJson(publicationEnvelope, bytes);
  if ("state" in envelope) return { kind: "closed", decisionId: envelope.decisionId };
  const { checksumSha256: digest, receipt } = envelope;
  const body = Buffer.from(receipt, "base64");
  const descriptor = {
    objectKey: stagingKey(reference.runId, reference.attemptId, digest),
    byteSize: body.length,
    checksumSha256: digest,
  };
  if (body.toString("base64") !== receipt)
    throw new InvalidRenderOutput("Invalid render publication backup encoding");
  return {
    kind: "published",
    receipt: descriptor,
    manifest: parseScopedRenderManifest(reference, descriptor, body),
    body,
  };
}

async function readPublication(storage: Reader, reference: Reference): Promise<Publication | null> {
  const bytes = await optionalJson(storage, reference, "publication", maxRenderReceiptBytes * 2);
  return bytes ? publicationFromBytes(reference, bytes) : null;
}

/** All races resolve on the same immutable slot; a lost PUT reply can be replayed. */
async function reservePublication(
  storage: StoredWriter,
  reference: Reference,
  body: Buffer,
): Promise<Buffer> {
  try {
    await writeImmutableRenderObject(
      storage,
      reference.workspaceId,
      key(reference, "publication"),
      body,
      "application/json",
    );
    return body;
  } catch (error) {
    const winner = await optionalJson(storage, reference, "publication", maxRenderReceiptBytes * 2);
    if (!winner) throw error;
    return winner;
  }
}

async function authorizePublication(
  storage: StoredWriter,
  reference: Reference,
  receipt: Buffer,
): Promise<void> {
  const body = Buffer.from(
    JSON.stringify({ checksumSha256: sha256Hex(receipt), receipt: receipt.toString("base64") }),
  );
  if (!(await reservePublication(storage, reference, body)).equals(body))
    throw new Error("Render receipt publication was fenced");
}

/** Only a persisted, scoped owner replacement decision may invoke this storage transition.
 * The caller must recheck the live DB decision before admitting any successor. */
export async function arbitrateRenderReplacement(
  storage: StoredWriter,
  input: Reference,
  decisionId: string,
): Promise<{ kind: "closed"; decisionId: string | null } | { kind: "published" }> {
  const reference = taskReference.parse(input);
  const decision = closedPublication.parse({ state: "closed", decisionId });
  if (
    renderHandoffEffect({
      event: "arbitrate",
      modernWriter: !!reference.writer,
      ownerDecision: !!decision.decisionId,
    }) !== "close-if-empty"
  )
    throw new Error("Original render has no publication fence");
  const winner = await reservePublication(
    storage,
    reference,
    Buffer.from(JSON.stringify(decision)),
  );
  const publication = publicationFromBytes(reference, winner);
  return publication.kind === "closed" ? publication : { kind: "published" };
}

async function publishCompletion(
  storage: StoredWriter,
  reference: Reference,
  receipt: StoragePutResult,
): Promise<StoragePutResult> {
  await writeImmutableRenderObject(
    storage,
    reference.workspaceId,
    key(reference, "completion"),
    Buffer.from(JSON.stringify(receipt)),
    "application/json",
  );
  return receipt;
}

// New paid work has one ECS logical execution via the exact persisted client
// token. Coalesce overlapping same-process deliveries before they can encode.
const activeAttempts = new Map<string, Promise<StoragePutResult>>();

export async function runStoredRenderTask(
  input: unknown,
  renderer: Pick<MediaRenderer, "renderFromAssets">,
  storage: StoredWriter,
): Promise<StoragePutResult> {
  const reference = taskReference.parse(input);
  const identity = `${reference.workspaceId}/${key(reference, "publication")}`;
  const active = activeAttempts.get(identity);
  if (active) return active;
  const work = finishStoredRender(reference, renderer, storage);
  activeAttempts.set(identity, work);
  try {
    return await work;
  } finally {
    activeAttempts.delete(identity);
  }
}

async function finishStoredRender(
  reference: Reference,
  renderer: Pick<MediaRenderer, "renderFromAssets">,
  storage: StoredWriter,
): Promise<StoragePutResult> {
  const input = await readSmallJson(storage, reference, "input", maxTaskBytes).then(
    (bytes) => ({ bytes }),
    (error: unknown) => ({ error }),
  );
  // One inventory, followed by the publication slot as its final control read.
  // A valid durable result can still be replayed when the old input is absent.
  const saved = await recoverStoredRender(reference, storage);
  if (saved) return saved;
  if ("error" in input) throw input.error;
  const { bytes } = input;
  if (sha256Hex(bytes) !== reference.inputChecksumSha256)
    throw new Error("Stored render manifest failed integrity validation");
  const task = parseRenderJson(renderTaskSchema, bytes);
  if (
    task.workspaceId !== reference.workspaceId ||
    task.runId !== reference.runId ||
    task.attemptId !== reference.attemptId
  )
    throw new Error("Stored render manifest belongs to a different attempt");

  const completed = await runRenderTask(task, renderer, storage, async (receipt) => {
    await authorizePublication(storage, reference, receipt);
  });
  return publishCompletion(storage, reference, completed);
}

function readableControl<T>(input: Promise<T>): Promise<T | "damaged"> {
  return input.catch((error: unknown) => {
    if (error instanceof InvalidRenderOutput) return "damaged";
    throw error;
  });
}

async function recoverStoredRender(
  reference: Reference,
  storage: StoredWriter,
): Promise<StoragePutResult | null> {
  const { publication, primary, candidate } = await inspectStoredReceipt(storage, reference, true);
  if (
    publication !== "damaged" &&
    renderHandoffEffect({
      event: "write",
      slot: publication?.kind ?? "empty",
    }) === "reject-writer"
  )
    throw new Error("Render receipt publication was fenced");

  const replay = renderHandoffEffect({
    event: "replay",
    uniqueVerified: !!candidate,
    damagedControl: !!(primary || publication),
  });
  if (replay === "hold") throw new InvalidRenderOutput("Stored render evidence is unusable");
  if (replay !== "finish-published" || !candidate) return null;
  if (primary) {
    // Do not overwrite a damaged or stale immutable pointer.
    return candidate.receipt;
  }
  if (
    publication !== "damaged" &&
    publication?.kind === "published" &&
    publication.receipt.checksumSha256 === candidate.receipt.checksumSha256
  )
    return finishPublishedRender(storage, reference, publication);
  if (publication === "damaged") return candidate.receipt;
  if (reference.writer)
    await authorizePublication(
      storage,
      reference,
      await readRenderReceiptBytes(storage, reference, candidate.receipt),
    );
  return publishCompletion(storage, reference, candidate.receipt);
}

async function finishPublishedRender(
  storage: StoredWriter,
  reference: Reference,
  publication: Extract<Publication, { kind: "published" }>,
): Promise<StoragePutResult> {
  // Candidate discovery has already fully verified the matching media.
  // The keyed receipt can be absent or its first reply lost. Accept only
  // identical bytes; a corrupt winner remains available for owner diagnosis.
  try {
    await readRenderManifest(storage, reference, publication.receipt);
  } catch (error) {
    if (error instanceof InvalidRenderOutput)
      return publishCompletion(storage, reference, publication.receipt);
    if (!(error instanceof StorageObjectNotFoundError)) throw error;
    await writeImmutableRenderObject(
      storage,
      reference.workspaceId,
      publication.receipt.objectKey,
      publication.body,
      "application/json",
    );
  }
  return publishCompletion(storage, reference, publication.receipt);
}
