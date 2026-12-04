import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  open,
  opendir,
  stat,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { sha256Hex } from "./checksum.js";
import { StorageObjectAlreadyExistsError, StorageObjectNotFoundError } from "./storage.port.js";
import type {
  DirectorCopy,
  StoragePort,
  StorageReader,
  StoragePutInput,
  StoragePutResult,
} from "./storage.port.js";

import { StoragePathError, workspaceObjectKey } from "./storage-path.js";

export { StoragePathError } from "./storage-path.js";

/**
 * Real filesystem storage adapter for local development and tests. It writes
 * bytes to disk and returns the checksum computed from those bytes. It never
 * reports a successful write that did not happen.
 */
export class LocalFilesystemStorageAdapter implements StoragePort {
  private readonly root: string;

  public constructor(root: string) {
    if (root.trim().length === 0) throw new Error("A local storage root is required");
    this.root = resolve(root);
  }

  public async putObject(input: StoragePutInput): Promise<StoragePutResult> {
    if (input.body.byteLength === 0) throw new Error("Refusing to store an empty object");
    const destination = this.resolveWorkspaceObject(input.workspaceId, input.objectKey);
    await mkdir(dirname(destination), { recursive: true });
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, input.body, { mode: 0o600, flag: "wx" });
      if (input.ifAbsent) {
        await link(temporary, destination).catch((error: unknown) => {
          if (typeof error === "object" && error && "code" in error && error.code === "EEXIST")
            throw new StorageObjectAlreadyExistsError();
          throw error;
        });
        await rm(temporary, { force: true });
      } else await rename(temporary, destination);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    return {
      objectKey: input.objectKey,
      byteSize: input.body.byteLength,
      checksumSha256: sha256Hex(input.body),
    };
  }

  public async openObject(input: {
    workspaceId: string;
    objectKey: string;
  }): Promise<StorageReader> {
    const handle = await open(
      this.resolveWorkspaceObject(input.workspaceId, input.objectKey),
      "r",
    ).catch((error: unknown) => {
      if (isMissingFile(error)) throw new StorageObjectNotFoundError();
      throw error;
    });
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error("Storage object must be a regular file");
      return {
        byteSize: stat.size,
        read: async (offset, length): Promise<Buffer> => {
          const buffer = Buffer.allocUnsafe(length);
          for (let read = 0; read < length;) {
            const result = await handle.read(buffer, read, length - read, offset + read);
            if (!result.bytesRead) return buffer.subarray(0, read);
            read += result.bytesRead;
          }
          return buffer;
        },
        close: () => handle.close(),
      };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  public async *listRenderReceipts(
    input: { workspaceId: string; objectKey: string },
    maxBytes: number,
  ): AsyncGenerator<StoragePutResult> {
    const root = this.resolveWorkspaceObject(input.workspaceId, input.objectKey);
    const directory = await opendir(root).catch((error: unknown) => {
      if (isMissingFile(error)) return null;
      throw error;
    });
    if (!directory) return;
    for await (const entry of directory) {
      if (!entry.isFile() || !/^[a-f0-9]{64}$/u.test(entry.name)) continue;
      const size = (
        await stat(resolve(root, entry.name)).catch((error: unknown) => {
          if (isMissingFile(error)) return null;
          throw error;
        })
      )?.size;
      if (size && size <= maxBytes)
        yield {
          objectKey: input.objectKey + "/" + entry.name,
          checksumSha256: entry.name,
          byteSize: size,
        };
    }
  }

  public async *listDirectorCopies(input: {
    workspaceId: string;
    objectKey: string;
  }): AsyncGenerator<DirectorCopy> {
    const directory = await opendir(
      this.resolveWorkspaceObject(input.workspaceId, input.objectKey),
    ).catch((error: unknown) => {
      if (!isMissingFile(error)) throw error;
      return null;
    });
    if (!directory) return;
    for await (const entry of directory) {
      if (!entry.isFile() || !/^[0-9a-f-]{36}\.json$/u.test(entry.name)) continue;
      const objectKey = `${input.objectKey}/${entry.name}`;
      const location = { workspaceId: input.workspaceId, objectKey };
      yield {
        objectKey,
        read: (): Promise<Buffer> => this.getObject(location),
        retire: (): Promise<void> => this.deleteObject(location),
      };
    }
  }

  public async getObject(input: { workspaceId: string; objectKey: string }): Promise<Buffer> {
    try {
      return await readFile(this.resolveWorkspaceObject(input.workspaceId, input.objectKey));
    } catch (error) {
      if (isMissingFile(error)) throw new StorageObjectNotFoundError();
      throw error;
    }
  }

  public async deleteObject(input: { workspaceId: string; objectKey: string }): Promise<void> {
    await rm(this.resolveWorkspaceObject(input.workspaceId, input.objectKey), { force: true });
  }

  private resolveWorkspaceObject(workspaceId: string, objectKey: string): string {
    const key = workspaceObjectKey(workspaceId, objectKey);
    const workspaceRoot = resolve(this.root, workspaceId);
    const destination = resolve(this.root, key);
    if (destination !== workspaceRoot && !destination.startsWith(`${workspaceRoot}${sep}`))
      throw new StoragePathError("Object key resolves outside the workspace storage root");
    return destination;
  }
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}
