export const STORAGE_PORT = "STORAGE_PORT";

/**
 * A real storage adapter raises this when the requested object does not exist.
 * Callers must distinguish a missing object from a transient storage failure;
 * they must never synthesize bytes or a success response for a missing object.
 */
export class StorageObjectNotFoundError extends Error {
  public constructor(message = "Storage object not found") {
    super(message);
    this.name = "StorageObjectNotFoundError";
  }
}

/** Conditional publication lost to an already-committed object. */
export class StorageObjectAlreadyExistsError extends Error {
  public constructor() {
    super("Storage object already exists");
    this.name = "StorageObjectAlreadyExistsError";
  }
}

export type StoragePutInput = Readonly<{
  workspaceId: string;
  objectKey: string;
  body: Buffer;
  contentType: string;
  ifAbsent?: boolean;
}>;

export type StoragePutResult = Readonly<{
  objectKey: string;
  byteSize: number;
  checksumSha256: string;
}>;

export type StorageReader = {
  byteSize: number;
  read(offset: number, length: number): Promise<Buffer>;
  close(): Promise<void>;
};

export type VersionedDownload = Readonly<{
  workspaceId: string;
  objectKey: string;
  checksumSha256: string;
  byteSize: number;
  expiresInSeconds: number;
}>;

export type DirectUpload = {
  uploadId: string;
  workspaceId: string;
  byteSize: number;
  contentType: string;
};
export type DirectUploadPort = {
  prepare(input: DirectUpload): Promise<{ url: string; fields: Record<string, string> }>;
  read(input: DirectUpload): Promise<Buffer>;
  remove(input: DirectUpload): Promise<void>;
};

export type DirectorCopy = {
  objectKey: string;
  read(): Promise<Buffer>;
  retire(): Promise<void>;
};

export interface StoragePort {
  readonly expiresRunDrafts?: boolean;
  readonly directUpload?: DirectUploadPort | undefined;
  signedVersionedDownload?(input: VersionedDownload): Promise<string | undefined>;
  /** Content-addressed objects small enough to be receipts in this exact staging directory. */
  listRenderReceipts?(
    input: { workspaceId: string; objectKey: string },
    maxBytes: number,
  ): AsyncIterable<StoragePutResult>;
  openObject?(
    input: { workspaceId: string; objectKey: string },
    signal?: AbortSignal,
  ): Promise<StorageReader>;
  /** Publish a complete object atomically and remove temporary bytes on failure. */
  putObject(input: StoragePutInput): Promise<StoragePutResult>;
  /** Retire verified, applied director copies without discarding versioned bytes blindly. */
  retireDirectorCopy?(input: { workspaceId: string; objectKey: string }): Promise<void>;
  /** Inventory one arm’s collection directory, with per-version read and retirement. */
  listDirectorCopies?(input: {
    workspaceId: string;
    objectKey: string;
  }): AsyncIterable<DirectorCopy>;
  getObject(input: { workspaceId: string; objectKey: string }): Promise<Buffer>;
  deleteObject(input: { workspaceId: string; objectKey: string }): Promise<void>;
}
