import { Readable } from "node:stream";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  ListObjectsV2Command,
  PutObjectTaggingCommand,
  PutObjectCommand,
  S3ServiceException,
  type S3Client,
} from "@aws-sdk/client-s3";
import { sha256Hex } from "./checksum.js";
import { workspaceObjectKey } from "./storage-path.js";
import {
  StorageObjectAlreadyExistsError,
  StorageObjectNotFoundError,
  type DirectorCopy,
  type StoragePort,
  type StoragePutInput,
  type StoragePutResult,
  type StorageReader,
  type VersionedDownload,
  type DirectUploadPort,
} from "./storage.port.js";

type GetSigner = (command: GetObjectCommand, expiresIn: number) => Promise<string>;

type ObjectLocation = { workspaceId: string; objectKey: string };

export class S3StorageAdapter implements StoragePort {
  public readonly expiresRunDrafts = true;
  public constructor(
    private readonly client: Pick<S3Client, "send">,
    private readonly bucket: string,
    private readonly signer?: GetSigner,
    public readonly directUpload?: DirectUploadPort,
    private readonly tagRetention = true,
  ) {}

  public async putObject(input: StoragePutInput): Promise<StoragePutResult> {
    if (!input.body.byteLength) throw new Error("Refusing to store an empty object");
    const checksumSha256 = sha256Hex(input.body);
    // Unresolved render evidence is not ordinary cache: its only copy may
    // arrive after the coordinator parks. Never give it a time-based TTL.
    const retention = input.objectKey.startsWith("runs/draft/") ? "draft" : undefined;
    await this.client
      .send(
        new PutObjectCommand({
          ...this.location(input),
          Body: input.body,
          ...(input.ifAbsent && { IfNoneMatch: "*" }),
          ...(this.tagRetention && retention && { Tagging: `rf-retention=${retention}` }),
          ContentType: input.contentType,
          ...(this.signer && { ChecksumSHA256: sha256Base64(checksumSha256) }),
        }),
      )
      .catch((error: unknown) => {
        if (
          input.ifAbsent &&
          error instanceof S3ServiceException &&
          error.$metadata.httpStatusCode === 412
        )
          throw new StorageObjectAlreadyExistsError();
        throw error;
      });
    return {
      objectKey: input.objectKey,
      byteSize: input.body.byteLength,
      checksumSha256,
    };
  }

  public async signedVersionedDownload(input: VersionedDownload): Promise<string | undefined> {
    if (
      !this.signer ||
      !Number.isSafeInteger(input.expiresInSeconds) ||
      input.expiresInSeconds < 1 ||
      input.expiresInSeconds > 60 ||
      !/^[a-f0-9]{64}$/u.test(input.checksumSha256)
    )
      return;
    const location = this.location(input);
    const head = await this.client
      .send(
        new HeadObjectCommand({
          ...location,
          ChecksumMode: "ENABLED",
        }),
      )
      .catch(rethrowReadError);
    const versionId = head.VersionId;
    if (
      !versionId ||
      versionId === "null" ||
      head.ContentLength !== input.byteSize ||
      head.ChecksumSHA256 !== sha256Base64(input.checksumSha256)
    )
      return;

    return this.signer(
      new GetObjectCommand({
        ...location,
        VersionId: versionId,
        ResponseContentType: "video/mp4",
        ResponseContentDisposition: 'inline; filename="run-artifact.mp4"',
        ResponseCacheControl: "private, no-store",
      }),
      input.expiresInSeconds,
    );
  }

  public async getObject(input: ObjectLocation): Promise<Buffer> {
    const response = await this.client
      .send(new GetObjectCommand(this.location(input)))
      .catch(rethrowReadError);
    return bufferBody(response);
  }

  public async openObject(input: ObjectLocation, signal?: AbortSignal): Promise<StorageReader> {
    const location = this.location(input);
    const options = signal ? { abortSignal: signal } : undefined;
    const response = await this.client
      .send(new HeadObjectCommand(location), options)
      .catch(rethrowReadError);
    const size = response.ContentLength;
    const etag = response.ETag;
    if (size === undefined || !Number.isSafeInteger(size) || size < 0 || !etag) {
      throw new Error("Storage object metadata is incomplete");
    }

    return {
      byteSize: size,
      read: async (offset, length): Promise<Buffer> => {
        if (
          !Number.isSafeInteger(offset) ||
          !Number.isSafeInteger(length) ||
          offset < 0 ||
          length < 0
        )
          throw new RangeError("Invalid storage object range");
        const count = Math.min(length, size - offset);
        if (count <= 0) return Buffer.alloc(0);
        const end = offset + count - 1;
        const range = await this.client
          .send(
            new GetObjectCommand({ ...location, IfMatch: etag, Range: `bytes=${offset}-${end}` }),
            options,
          )
          .catch(rethrowReadError);
        if (
          range.ContentRange !== `bytes ${offset}-${end}/${size}` ||
          (range.ContentLength !== undefined && range.ContentLength !== count)
        ) {
          if (range.Body instanceof Readable) range.Body.destroy();
          throw new Error("Storage returned an inconsistent object range");
        }
        const body = await bufferBody(range);
        if (body.byteLength !== count)
          throw new Error("Storage returned an inconsistent object range");
        return body;
      },
      close: async () => undefined,
    };
  }

  public async retireDirectorCopy(input: ObjectLocation): Promise<void> {
    const location = this.location(input);
    let latest: { versionId: string | undefined } | undefined;
    const tag = async (versionId: string | undefined): Promise<void> => {
      await this.client
        .send(
          new PutObjectTaggingCommand({
            ...location,
            VersionId: versionId,
            Tagging: { TagSet: [{ Key: "rf-retention", Value: "director-applied" }] },
          }),
        )
        .catch((error: unknown) => {
          if (!isMissingObject(error)) throw error;
        });
    };
    let next: { KeyMarker?: string; VersionIdMarker?: string } = {};
    for (;;) {
      const versions = await this.client.send(
        new ListObjectVersionsCommand({
          Bucket: location.Bucket,
          Prefix: location.Key,
          ...next,
        }),
      );
      for (const version of versions.Versions ?? []) {
        if (version.Key !== location.Key) continue;
        if (version.IsLatest) latest = { versionId: version.VersionId };
        else await tag(version.VersionId);
      }
      if (!versions.IsTruncated || versions.NextKeyMarker !== location.Key) break;
      if (
        next.KeyMarker === versions.NextKeyMarker &&
        next.VersionIdMarker === versions.NextVersionIdMarker
      )
        throw new Error("Director copy version listing did not advance");
      next = {
        KeyMarker: versions.NextKeyMarker,
        ...(versions.NextVersionIdMarker && { VersionIdMarker: versions.NextVersionIdMarker }),
      };
    }
    // Don't allow the current object to expire while older copies still need tagging.
    if (latest) await tag(latest.versionId);
  }

  public async *listRenderReceipts(
    input: ObjectLocation,
    maxBytes: number,
  ): AsyncGenerator<StoragePutResult> {
    const { Bucket, Key } = this.location(input);
    const Prefix = Key + "/";
    let cursor: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket,
          Prefix,
          ContinuationToken: cursor,
          MaxKeys: 100,
        }),
      );
      for (const item of page.Contents ?? []) {
        if (!item.Key?.startsWith(Prefix) || !item.Size || item.Size > maxBytes) continue;
        const digest = item.Key.slice(Prefix.length);
        if (/^[a-f0-9]{64}$/u.test(digest))
          yield {
            objectKey: input.objectKey + "/" + digest,
            checksumSha256: digest,
            byteSize: item.Size,
          };
      }
      if (!page.IsTruncated) return;
      if (!page.NextContinuationToken || page.NextContinuationToken === cursor)
        throw new Error("Render staging inventory did not advance");
      cursor = page.NextContinuationToken;
    } while (cursor);
  }

  public async *listDirectorCopies(input: ObjectLocation): AsyncGenerator<DirectorCopy> {
    const { Bucket, Key } = this.location(input);
    const prefix = `${Key}/`;
    let marker: { KeyMarker?: string; VersionIdMarker?: string } = {};
    for (;;) {
      const page = await this.client.send(
        new ListObjectVersionsCommand({
          Bucket,
          Prefix: prefix,
          MaxKeys: 100,
          ...marker,
        }),
      );
      for (const entry of page.Versions ?? []) {
        if (!entry.Key?.startsWith(prefix) || !entry.VersionId) continue;
        const file = entry.Key.slice(prefix.length);
        if (!/^[0-9a-f-]{36}\.json$/u.test(file)) continue;
        const location = { Bucket, Key: entry.Key, VersionId: entry.VersionId };
        yield {
          objectKey: `${input.objectKey}/${file}`,
          read: async (): Promise<Buffer> =>
            bufferBody(
              await this.client.send(new GetObjectCommand(location)).catch(rethrowReadError),
            ),
          retire: async (): Promise<void> => {
            await this.client
              .send(
                new PutObjectTaggingCommand({
                  ...location,
                  Tagging: { TagSet: [{ Key: "rf-retention", Value: "director-applied" }] },
                }),
              )
              .catch(rethrowReadError);
          },
        };
      }
      if (!page.IsTruncated) return;
      if (
        !page.NextKeyMarker ||
        (marker.KeyMarker === page.NextKeyMarker &&
          marker.VersionIdMarker === page.NextVersionIdMarker)
      )
        throw new Error("Director copy inventory did not advance");
      marker = {
        KeyMarker: page.NextKeyMarker,
        ...(page.NextVersionIdMarker && { VersionIdMarker: page.NextVersionIdMarker }),
      };
    }
  }

  public async deleteObject(input: ObjectLocation): Promise<void> {
    await this.client.send(new DeleteObjectCommand(this.location(input)));
  }

  private location(input: ObjectLocation): { Bucket: string; Key: string } {
    return { Bucket: this.bucket, Key: workspaceObjectKey(input.workspaceId, input.objectKey) };
  }
}

function isMissingObject(error: unknown): boolean {
  return (
    error instanceof S3ServiceException &&
    (error.name === "NoSuchKey" || error.name === "NoSuchVersion" || error.name === "NotFound")
  );
}

function rethrowReadError(error: unknown): never {
  if (isMissingObject(error)) throw new StorageObjectNotFoundError();
  throw error;
}

async function bufferBody(response: {
  Body?: { transformToByteArray(): Promise<Uint8Array> };
}): Promise<Buffer> {
  if (!response.Body) throw new Error("Storage returned no object body");
  return Buffer.from(await response.Body.transformToByteArray());
}

function sha256Base64(hex: string): string {
  return Buffer.from(hex, "hex").toString("base64");
}
