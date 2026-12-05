import { readFile } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { S3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunsArtifacts } from "../../runs/runs.artifacts.js";
import type { RunsStore } from "../../runs/runs.store.js";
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
  let forbidden: boolean;

  beforeEach(async () => {
    objects = new Map();
    unavailable = false;
    forbidden = false;
    server = createServer((request, response) => {
      if (forbidden) return failure(response, 403, "AccessDenied");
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

  it.each([true, false])(
    "retains late held render evidence after the old seven-day window (tagging: %s)",
    async (tagging) => {
      const target = new S3StorageAdapter(client, "fixtures", undefined, undefined, tagging);
      const send = vi.spyOn(client, "send");
      const { Rules } = JSON.parse(
        await readFile(
          new URL("../../../../../../infra/s3-media-lifecycle.json", import.meta.url),
          "utf8",
        ),
      ) as {
        Rules: Array<{
          Status: string;
          Filter: { Prefix?: string; Tag?: { Key: string; Value: string } };
          Expiration?: { Days?: number };
          NoncurrentVersionExpiration?: { NoncurrentDays: number };
        }>;
      };
      const held = "render-staging/run/attempt";
      for (const leaf of ["video", "cover", "digest", "publication", "completion", "input"]) {
        const input = { ...location, objectKey: `${held}/${leaf}` };
        await target.putObject({ ...input, body, contentType: "application/octet-stream" });
        const command = send.mock.lastCall?.[0].input as { Tagging?: string };
        for (const rule of Rules) {
          if (rule.Status !== "Enabled") continue;
          const byPrefix =
            rule.Filter.Prefix !== undefined &&
            `${location.workspaceId}/${input.objectKey}`.startsWith(rule.Filter.Prefix);
          const byTag =
            rule.Filter.Tag &&
            command.Tagging === `${rule.Filter.Tag.Key}=${rule.Filter.Tag.Value}`;
          if (byPrefix || byTag) {
            expect(rule.Expiration?.Days).toBeUndefined();
            expect(rule.NoncurrentVersionExpiration).toBeUndefined();
          }
        }
        await expect(target.getObject(input)).resolves.toEqual(body);
      }
    },
  );

  it("assigns lifecycle retention only to drafts and leaves held staging untagged", async () => {
    const send = vi.spyOn(client, "send");
    for (const [objectKey, tag] of [
      ["runs/draft/clip", "draft"],
      ["render-staging/attempt/video", null],
      ["runs/final/video", null],
      ["runs/text-evidence/attempt/file", null],
    ] as const) {
      await storage.putObject({
        ...location,
        objectKey,
        body,
        contentType: "application/octet-stream",
      });
      expect(send.mock.lastCall?.[0].input).toMatchObject(
        tag ? { Tagging: "rf-retention=" + tag } : {},
      );
      if (!tag) expect(send.mock.lastCall?.[0].input).not.toHaveProperty("Tagging");
    }
    const artifacts = new RunsArtifacts(storage, {} as RunsStore);
    const context = {
      workspaceId: location.workspaceId,
      userId: other.workspaceId,
      role: "OWNER" as const,
    };
    await artifacts.sweep(context);
    await artifacts.sweep(context);
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("keeps a denied completion lookup distinguishable from a genuinely missing object", async () => {
    await expect(storage.openObject(location)).rejects.toBeInstanceOf(StorageObjectNotFoundError);
    forbidden = true;
    await expect(storage.openObject(location)).rejects.toMatchObject({
      $metadata: { httpStatusCode: 403 },
    });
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

it("rejects an ignored range before buffering a whole artifact", async () => {
  const transformToByteArray = vi.fn().mockResolvedValue(body);
  const send = vi
    .fn()
    .mockResolvedValueOnce({ ETag: '"fixture"', ContentLength: 128 * 1024 * 1024 })
    .mockResolvedValueOnce({ Body: { transformToByteArray }, ContentLength: 128 * 1024 * 1024 });
  const storage = new S3StorageAdapter({ send: send as S3Client["send"] }, "private");
  const reader = await storage.openObject(location);
  try {
    await expect(reader.read(0, 8 * 1024 * 1024)).rejects.toThrow("inconsistent object range");
    expect(transformToByteArray).not.toHaveBeenCalled();
  } finally {
    await reader.close();
  }
});
