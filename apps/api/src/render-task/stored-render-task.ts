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
  readStagedRenderMedia,
  stagingKey,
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
type JsonKind = "input" | "completion" | "publication";
type Reader = Pick<StoragePort, "openObject">;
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
): Promise<boolean> {
  return !!(await stoppedRenderReceipt(storage, reference, allowPendingBackup));
}

/** Owner verification is read-only, and never materializes either media payload in memory. */
export async function stoppedRenderReceipt(
  storage: StoragePort,
  reference: Reference,
  allowPendingBackup = false,
): Promise<RenderCandidate | null> {
  return discoverStoppedRender(storage, reference, allowPendingBackup, async (candidate) => {
    await verifyStagedRenderMedia(storage, reference, candidate.manifest);
    return candidate;
  });
}

/** Worker uses the same discovery but carries the already verified bytes into adoption. */
export async function readStoppedRender(
  storage: StoragePort,
  reference: Reference,
  allowPendingBackup = true,
): Promise<{ candidate: RenderCandidate; media: StagedRenderMedia } | null> {
  return discoverStoppedRender(storage, reference, allowPendingBackup, async (candidate) => ({
    candidate,
    media: await readStagedRenderMedia(storage, reference, candidate.manifest),
  }));
}

function invalidOrMissing(error: unknown): boolean {
  return error instanceof InvalidRenderOutput || error instanceof StorageObjectNotFoundError;
}

async function discoverStoppedRender<T>(
  storage: StoragePort,
  input: Reference,
  allowPendingBackup: boolean,
  verify: (candidate: RenderCandidate) => Promise<T>,
): Promise<T | null> {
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
      if (!invalidOrMissing(error)) throw error;
    }
    if (verified.size > 1)
      throw new Error("Multiple verified render receipts require reconciliation");
  }

  try {
    const primary = await readRenderCompletion(storage, reference);
    if (primary) await consider(primary);
  } catch (error) {
    if (!invalidOrMissing(error)) throw error;
  }

  // A healthy primary and the same publication winner establish the result
  // without a directory scan. Unreadable control is not a definitive miss.
  const primary = verified.values().next().value;
  let publication =
    primary === undefined ? undefined : await readablePublication(storage, reference);
  if (publication?.kind === "published" && verified.has(publication.receipt.checksumSha256))
    return primary ?? null;

  if (!storage.listRenderReceipts) throw new Error("Render receipt inventory is unavailable");
  const directory = { workspaceId: reference.workspaceId, objectKey: scopeDirectory(reference) };
  for await (const receipt of storage.listRenderReceipts(directory, maxRenderReceiptBytes)) {
    if (!verifiedMedia.has(receipt.objectKey)) await consider(receipt);
  }

  if (publication === undefined) publication = await readablePublication(storage, reference);
  let pending = false;
  if (publication?.kind === "published" && !verified.has(publication.receipt.checksumSha256)) {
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
  return verified.values().next().value ?? null;
}

export class ReceiptPublicationPending extends Error {}

type Publication =
  | { kind: "closed" }
  | { kind: "published"; receipt: StoragePutResult; manifest: StagedRenderManifest; body: Buffer };

const legacyClosed = Buffer.from("closed");
const closedPublication = z.strictObject({ state: z.literal("closed"), decisionId: z.uuid() });
const publishedEnvelope = z.strictObject({ checksumSha256, receipt: z.string() });
const publicationEnvelope = z.union([closedPublication, publishedEnvelope]);

function publicationFromBytes(reference: Reference, bytes: Buffer): Publication {
  if (!reference.writer && bytes.equals(legacyClosed)) return { kind: "closed" };
  const envelope = parseRenderJson(publicationEnvelope, bytes);
  if ("state" in envelope) return { kind: "closed" };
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

function readablePublication(storage: Reader, reference: Reference): Promise<Publication | null> {
  return readPublication(storage, reference).catch((error: unknown) => {
    // Preserve definitively invalid control. Independently verified evidence
    // can still be adopted. Temporary I/O and access denial must hold.
    if (error instanceof InvalidRenderOutput) return null;
    throw error;
  });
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

/** Only a persisted, scoped owner replacement decision may invoke this storage transition.
 * The caller must recheck the live DB decision before admitting any successor. */
export async function arbitrateRenderReplacement(
  storage: StoredWriter,
  input: Reference,
  decisionId: string,
): Promise<"closed" | "published"> {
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
  return publicationFromBytes(reference, winner).kind;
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
  const existing = await readRenderCompletion(storage, reference);
  const publication = await readPublication(storage, reference);
  if (
    renderHandoffEffect({ event: "write", slot: publication?.kind ?? "empty" }) === "reject-writer"
  )
    throw new Error("Render receipt publication was fenced");
  if (existing) {
    if (
      publication?.kind === "published" &&
      publication.receipt.checksumSha256 !== existing.checksumSha256
    )
      throw new Error("Conflicting stored render completions");
    const manifest = await readRenderManifest(storage, reference, existing);
    await verifyStagedRenderMedia(storage, reference, manifest);
    return existing;
  }
  if (publication?.kind === "published")
    return finishPublishedRender(storage, reference, publication);

  const bytes = await readSmallJson(storage, reference, "input", maxTaskBytes);
  if (sha256Hex(bytes) !== reference.inputChecksumSha256)
    throw new Error("Stored render manifest failed integrity validation");
  const task = parseRenderJson(renderTaskSchema, bytes);
  if (
    task.workspaceId !== reference.workspaceId ||
    task.runId !== reference.runId ||
    task.attemptId !== reference.attemptId
  )
    throw new Error("Stored render manifest belongs to a different attempt");

  // Check again after the input read, never start a new encode behind a
  // durable handoff or a persisted close seen before admission to FFmpeg.
  const latest = await readPublication(storage, reference);
  if (renderHandoffEffect({ event: "write", slot: latest?.kind ?? "empty" }) === "reject-writer")
    throw new Error("Render receipt publication was fenced");
  if (latest?.kind === "published") return finishPublishedRender(storage, reference, latest);
  const completed = await runRenderTask(task, renderer, storage, async (receipt) => {
    const checksumSha256 = sha256Hex(receipt);
    const bytes = Buffer.from(
      JSON.stringify({ checksumSha256, receipt: receipt.toString("base64") }),
    );
    const saved = await reservePublication(storage, reference, bytes);
    if (!saved.equals(bytes)) throw new Error("Render receipt publication was fenced");
  });
  return publishCompletion(storage, reference, completed);
}

async function finishPublishedRender(
  storage: StoredWriter,
  reference: Reference,
  publication: Extract<Publication, { kind: "published" }>,
): Promise<StoragePutResult> {
  await verifyStagedRenderMedia(storage, reference, publication.manifest);
  // The keyed receipt can be absent or its first reply lost. Accept only
  // identical bytes; a corrupt winner remains available for owner diagnosis.
  try {
    await readRenderManifest(storage, reference, publication.receipt);
  } catch (error) {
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

function scopeDirectory(reference: Reference): string {
  return `render-staging/${reference.runId}/${reference.attemptId}`;
}

function key(reference: Reference, kind: JsonKind): string {
  const fence = reference.writer ? `-${reference.writer.fence}` : "";
  return `${scopeDirectory(reference)}/${kind}-${reference.inputChecksumSha256}${fence}.json`;
}

async function optionalJson(
  storage: Reader,
  reference: Reference,
  kind: JsonKind,
  cap: number,
): Promise<Buffer | null> {
  return readSmallJson(storage, reference, kind, cap).catch((error: unknown) => {
    if (error instanceof StorageObjectNotFoundError) return null;
    throw error;
  });
}

async function readSmallJson(
  storage: Reader,
  reference: Reference,
  kind: JsonKind,
  cap: number,
): Promise<Buffer> {
  const objectKey = key(reference, kind);
  if (!storage.openObject) throw new Error("Stored render requires bounded reads");
  const reader = await storage.openObject({ workspaceId: reference.workspaceId, objectKey });
  try {
    if (reader.byteSize <= 0 || reader.byteSize > cap)
      throw new InvalidRenderOutput("Stored render JSON size is invalid");
    const bytes = await reader.read(0, reader.byteSize);
    if (bytes.length !== reader.byteSize) throw new Error("Incomplete stored render JSON");
    return bytes;
  } finally {
    await reader.close();
  }
}
