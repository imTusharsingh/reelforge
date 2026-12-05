import { z } from "zod";
import { sha256Hex } from "../modules/asset/storage/checksum.js";
import {
  StorageObjectNotFoundError,
  StorageObjectAlreadyExistsError,
  type StoragePort,
  type StoragePutResult,
} from "../modules/asset/storage/storage.port.js";
import type { MediaRenderer } from "../modules/composition/media-render.js";
import {
  InvalidRenderOutput,
  maxRenderReceiptBytes,
  parseRenderJson,
  stagingKey,
  verifyStagedRender,
  renderResultSchema,
} from "./render-task-result.js";
import { renderTaskChecksum, renderTaskSchema, runRenderTask } from "./render-task.js";

const checksumSha256 = z.string().regex(/^[a-f0-9]{64}$/u);
export const taskReference = z.object({
  workspaceId: z.uuid(),
  runId: z.uuid(),
  attemptId: z.uuid(),
  inputChecksumSha256: checksumSha256,
});
type Reference = z.infer<typeof taskReference>;
type JsonKind = "input" | "completion" | "publication";
type Reader = Pick<StoragePort, "openObject">;
const pointer = z.strictObject({
  objectKey: z.string().max(200),
  checksumSha256,
  byteSize: z
    .int()
    .positive()
    .max(1024 * 1024),
});
const maxTaskBytes = 64 * 1024;

export async function storeRenderInput(
  storage: Pick<StoragePort, "putObject">,
  input: unknown,
): Promise<Reference> {
  const task = renderTaskSchema.parse(input);
  const reference = taskReference.parse({ ...task, inputChecksumSha256: renderTaskChecksum(task) });
  const body = Buffer.from(JSON.stringify(task));
  if (body.length > maxTaskBytes) throw new Error("Render manifest is too large");
  await putJson(storage, reference, "input", body);
  return reference;
}

export async function readRenderCompletion(
  storage: Reader,
  input: unknown,
): Promise<StoragePutResult | null> {
  const reference = taskReference.parse(input);
  const bytes = await readSmallJson(storage, reference, "completion", 4096).catch(
    (error: unknown) => {
      if (error instanceof StorageObjectNotFoundError) return null;
      throw error;
    },
  );
  if (!bytes) return null;
  const saved = parseRenderJson(pointer, bytes);
  if (saved.objectKey !== stagingKey(reference.runId, reference.attemptId, saved.checksumSha256))
    throw new InvalidRenderOutput("Stored render completion points outside its attempt");
  return saved;
}

export async function verifyStoppedRender(
  storage: StoragePort,
  reference: Reference,
  restorePublication = false,
): Promise<boolean> {
  return !!(await stoppedRenderReceipt(storage, reference, restorePublication));
}

function invalidOrMissing(error: unknown): boolean {
  return error instanceof InvalidRenderOutput || error instanceof StorageObjectNotFoundError;
}

/** Only after shutdown. A failed primary pointer never masks uniquely verifiable staged output. */
export async function stoppedRenderReceipt(
  storage: StoragePort,
  reference: Reference,
  restorePublication = false,
): Promise<StoragePutResult | null> {
  try {
    const existing = await readRenderCompletion(storage, reference);
    if (existing) {
      await verifyStagedRender(storage, reference, existing);
      return existing;
    }
  } catch (error) {
    if (!invalidOrMissing(error)) throw error;
  }
  if (!storage.listRenderReceipts) throw new Error("Render receipt inventory is unavailable");
  const objectKey = `render-staging/${reference.runId}/${reference.attemptId}`;
  const verified = new Map<string, StoragePutResult>();
  for await (const receipt of storage.listRenderReceipts(
    { workspaceId: reference.workspaceId, objectKey },
    maxRenderReceiptBytes,
  )) {
    try {
      await verifyStagedRender(storage, reference, receipt);
      verified.set(receipt.checksumSha256, receipt);
    } catch (error) {
      if (!invalidOrMissing(error)) throw error;
    }
  }
  const intent = await closePublication(storage, reference, restorePublication);
  if (intent && !verified.has(intent.checksumSha256)) {
    try {
      await verifyStagedRender(storage, reference, intent);
      verified.set(intent.checksumSha256, intent);
    } catch (error) {
      if (!invalidOrMissing(error)) throw error;
    }
  }
  if (verified.size > 1)
    throw new Error("Multiple verified render receipts require reconciliation");
  return verified.values().next().value ?? null;
}

async function receiptExists(
  storage: StoragePort,
  reference: Reference,
  receipt: StoragePutResult,
): Promise<boolean> {
  if (!storage.openObject) throw new Error("Render recovery requires bounded reads");
  const reader = await storage
    .openObject({
      workspaceId: reference.workspaceId,
      objectKey: receipt.objectKey,
    })
    .catch((error: unknown) => {
      if (error instanceof StorageObjectNotFoundError) return null;
      throw error;
    });
  if (!reader) return false;
  await reader.close();
  return true;
}

export class ReceiptPublicationPending extends Error {}

const closed = Buffer.from("closed");

async function reservePublication(
  storage: Reader & Pick<StoragePort, "putObject">,
  reference: Reference,
  bytes: Buffer,
): Promise<Buffer> {
  try {
    await putJson(storage, reference, "publication", bytes);
    return bytes;
  } catch (error) {
    if (!(error instanceof StorageObjectAlreadyExistsError)) throw error;
    return readSmallJson(storage, reference, "publication", maxRenderReceiptBytes * 2);
  }
}

/** Either shutdown closes the slot first or the renderer's exact digest wins.
 * An outstanding receipt is checked by key, independent of listing visibility. */
async function closePublication(
  storage: StoragePort,
  reference: Reference,
  restore: boolean,
): Promise<StoragePutResult | null> {
  const bytes = await reservePublication(storage, reference, closed);
  if (bytes.equals(closed)) return null;
  const { checksumSha256: digest, receipt } = parseRenderJson(
    z.strictObject({ checksumSha256, receipt: z.string() }),
    bytes,
  );
  const body = Buffer.from(receipt, "base64");
  const manifest = parseRenderJson(renderResultSchema, body);
  if (
    sha256Hex(body) !== digest ||
    manifest.workspaceId !== reference.workspaceId ||
    manifest.runId !== reference.runId ||
    manifest.attemptId !== reference.attemptId ||
    manifest.inputChecksumSha256 !== reference.inputChecksumSha256
  )
    throw new Error("Scoped render publication intent failed verification");
  const result = {
    objectKey: stagingKey(reference.runId, reference.attemptId, digest),
    byteSize: body.length,
    checksumSha256: digest,
  };
  if (!(await receiptExists(storage, reference, result))) {
    if (!restore) throw new ReceiptPublicationPending();
    try {
      await storage.putObject({
        workspaceId: reference.workspaceId,
        objectKey: result.objectKey,
        body,
        contentType: "application/json",
        ifAbsent: true,
      });
    } catch (error) {
      if (!(error instanceof StorageObjectAlreadyExistsError)) throw error;
    }
  }
  return result;
}

async function publishCompletion(
  storage: Reader & Pick<StoragePort, "putObject">,
  reference: Reference,
  receipt: StoragePutResult,
): Promise<StoragePutResult> {
  try {
    await putJson(storage, reference, "completion", Buffer.from(JSON.stringify(receipt)));
    return receipt;
  } catch (error) {
    if (!(error instanceof StorageObjectAlreadyExistsError)) throw error;
    const published = await readRenderCompletion(storage, reference);
    if (!published || published.checksumSha256 !== receipt.checksumSha256)
      throw new Error("Conflicting stored render completions");
    return published;
  }
}

/** Process an immutable manifest without passing transcript or signed asset URLs in task arguments. */
export async function runStoredRenderTask(
  input: unknown,
  renderer: Pick<MediaRenderer, "renderFromAssets">,
  storage: Reader & Pick<StoragePort, "putObject">,
): Promise<StoragePutResult> {
  const reference = taskReference.parse(input);
  const existing = await readRenderCompletion(storage, reference);
  if (existing) return existing;
  const bytes = await readSmallJson(storage, reference, "input", maxTaskBytes);
  if (sha256Hex(bytes) !== reference.inputChecksumSha256)
    throw new Error("Stored render manifest failed integrity validation");
  const task = renderTaskSchema.parse(JSON.parse(bytes.toString("utf8")) as unknown);
  if (
    task.workspaceId !== reference.workspaceId ||
    task.runId !== reference.runId ||
    task.attemptId !== reference.attemptId
  )
    throw new Error("Stored render manifest belongs to a different attempt");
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

function key(reference: Reference, kind: JsonKind): string {
  return `render-staging/${reference.runId}/${reference.attemptId}/${kind}-${reference.inputChecksumSha256}.json`;
}

async function putJson(
  storage: Pick<StoragePort, "putObject">,
  reference: Reference,
  kind: JsonKind,
  body: Buffer,
): Promise<void> {
  const objectKey = key(reference, kind);
  const result = await storage.putObject({
    workspaceId: reference.workspaceId,
    objectKey,
    body,
    contentType: "application/json",
    ifAbsent: kind !== "input",
  });
  if (
    result.objectKey !== objectKey ||
    result.byteSize !== body.length ||
    result.checksumSha256 !== sha256Hex(body)
  )
    throw new Error("Stored render JSON acknowledgment did not match");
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
