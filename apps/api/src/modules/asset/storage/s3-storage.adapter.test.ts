import { buffer } from "node:stream/consumers";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { S3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "./checksum.js";
import { S3StorageAdapter } from "./s3-storage.adapter.js";
import { StorageObjectNotFoundError } from "./storage.port.js";

const location = {
  workspaceId: "8448b925-3e38-4455-9c33-91ce2302be5c",
  objectKey: "runs/fixture.mp4",
};
const other = { ...location, workspaceId: "dcc6f193-a20f-4368-95e1-69b191df8df9" };
const body = Buffer.from("fake-video");
type Stored = { body: Buffer; etag: string };

describe("S3-compatible storage over HTTP", () => {
  let client: S3Client;
  let storage: S3StorageAdapter;
  let server: ReturnType<typeof createServer>;
  let objects: Map<string, Stored>;
  let unavailable: boolean;

  beforeEach(async () => {
    objects = new Map();
    unavailable = false;
    server = createServer((request, response) => {
      if (unavailable) return failure(response, 503, "ServiceUnavailable");
      void serve(objects, request, response).catch(() => failure(response, 500, "InternalError"));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No local test server");
    client = new S3Client({
      region: "auto",
      endpoint: `http://127.0.0.1:${address.port}`,
      forcePathStyle: true,
      credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
      maxAttempts: 1,
    });
    storage = new S3StorageAdapter(client, "fixtures");
  });

  afterEach(async () => {
    client?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("writes and reads through separate adapter instances, and deletes only within the workspace", async () => {
    const readerProcess = new S3StorageAdapter(client, "fixtures");
    await expect(
      storage.putObject({ ...location, body, contentType: "video/mp4" }),
    ).resolves.toEqual({
      objectKey: location.objectKey,
      checksumSha256: sha256Hex(body),
      byteSize: body.length,
    });
    await storage.putObject({ ...other, body, contentType: "video/mp4" });
    await expect(readerProcess.getObject(location)).resolves.toEqual(body);
    const reader = await readerProcess.openObject(location);
    expect(reader.byteSize).toBe(body.length);
    await expect(reader.read(1, 3)).resolves.toEqual(body.subarray(1, 4));
    await expect(reader.read(body.length - 2, 8)).resolves.toEqual(body.subarray(-2));
    await expect(reader.read(body.length, 1)).resolves.toEqual(Buffer.alloc(0));
    await reader.close();
    await storage.deleteObject(location);
    await expect(readerProcess.getObject(location)).rejects.toBeInstanceOf(
      StorageObjectNotFoundError,
    );
    await expect(readerProcess.openObject(location)).rejects.toBeInstanceOf(
      StorageObjectNotFoundError,
    );
    await expect(readerProcess.getObject(other)).resolves.toEqual(body);
  });

  it("signs only a matching storage-verified version of the object", async () => {
    const clientSigner = vi.fn().mockResolvedValue("https://fixture.invalid/versioned");
    const signed = new S3StorageAdapter(client, "fixtures", clientSigner);
    const stored = await signed.putObject({ ...location, body, contentType: "video/mp4" });
    const target = { ...location, ...stored, expiresInSeconds: 30 };
    await expect(signed.signedVersionedDownload(target)).resolves.toBe(
      "https://fixture.invalid/versioned",
    );
    expect(clientSigner).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          Bucket: "fixtures",
          Key: `${location.workspaceId}/${location.objectKey}`,
          VersionId: "fixture-version",
          ResponseCacheControl: "private, no-store",
        }),
      }),
      30,
    );
    await expect(
      signed.signedVersionedDownload({ ...target, checksumSha256: "0".repeat(64) }),
    ).resolves.toBeUndefined();
    await expect(
      signed.signedVersionedDownload({ ...target, byteSize: target.byteSize + 1 }),
    ).resolves.toBeUndefined();
    await expect(
      signed.signedVersionedDownload({ ...target, expiresInSeconds: 61 }),
    ).resolves.toBeUndefined();
    expect(clientSigner).toHaveBeenCalledTimes(1);
  });

  it("passes download cancellation to both S3 metadata and range requests", async () => {
    await storage.putObject({ ...location, body, contentType: "video/mp4" });
    const send = vi.spyOn(client, "send");
    const controller = new AbortController();
    const reader = await storage.openObject(location, controller.signal);
    await expect(reader.read(0, 2)).resolves.toEqual(body.subarray(0, 2));
    expect(send).toHaveBeenCalledTimes(2);
    for (const [, options] of send.mock.calls)
      expect(options).toEqual({ abortSignal: controller.signal });
    controller.abort();
    await expect(reader.read(0, 2)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects an object replaced between metadata and range read", async () => {
    await storage.putObject({ ...location, body, contentType: "video/mp4" });
    const reader = await storage.openObject(location);
    await storage.putObject({
      ...location,
      body: Buffer.from("new-video!"),
      contentType: "video/mp4",
    });
    await expect(reader.read(0, 3)).rejects.toMatchObject({ name: "PreconditionFailed" });
  });

  it("does not present storage failures as missing objects or successful writes", async () => {
    unavailable = true;
    await expect(storage.openObject(location)).rejects.toMatchObject({
      $metadata: { httpStatusCode: 503 },
    });
    await expect(
      storage.putObject({ ...location, body, contentType: "video/mp4" }),
    ).rejects.toMatchObject({
      $metadata: { httpStatusCode: 503 },
    });
    await expect(
      storage.deleteObject({ ...location, objectKey: "runs/../outside" }),
    ).rejects.toThrow("traversal");
  });
});

function failure(response: ServerResponse, status: number, code: string): void {
  response.writeHead(status, { "content-type": "application/xml" });
  response.end(`<Error><Code>${code}</Code></Error>`);
}

async function serve(
  objects: Map<string, Stored>,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const key = new URL(request.url ?? "/", "http://localhost").pathname;
  if (request.method === "PUT") {
    const bytes = await buffer(request);
    objects.set(key, { body: bytes, etag: `"${sha256Hex(bytes)}"` });
    response.end();
    return;
  }
  if (request.method === "DELETE") {
    objects.delete(key);
    response.writeHead(204).end();
    return;
  }
  const object = objects.get(key);
  if (!object) return failure(response, 404, "NoSuchKey");
  if (request.headers["if-match"] && request.headers["if-match"] !== object.etag)
    return failure(response, 412, "PreconditionFailed");
  const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
  if (range) {
    const [, start, end] = range;
    const bytes = object.body.subarray(Number(start), Number(end) + 1);
    response
      .writeHead(206, {
        etag: object.etag,
        "content-length": bytes.length,
        "content-range": `bytes ${start}-${end}/${object.body.length}`,
      })
      .end(bytes);
    return;
  }
  response.writeHead(200, {
    etag: object.etag,
    "content-length": object.body.length,
    "x-amz-version-id": "fixture-version",
    "x-amz-checksum-sha256": Buffer.from(sha256Hex(object.body), "hex").toString("base64"),
  });
  response.end(request.method === "HEAD" ? undefined : object.body);
}
