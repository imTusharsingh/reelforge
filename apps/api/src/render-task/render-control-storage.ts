import type { z } from "zod";
import {
  StorageObjectNotFoundError,
  type StoragePort,
} from "../modules/asset/storage/storage.port.js";
import { InvalidRenderOutput, renderControlKey as key } from "./render-task-result.js";
import type { taskReference } from "./render-task-protocol.js";

type Reference = z.infer<typeof taskReference>;
type Reader = Pick<StoragePort, "openObject">;
type JsonKind = Parameters<typeof key>[1];

export async function optionalJson(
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

export async function readSmallJson(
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
