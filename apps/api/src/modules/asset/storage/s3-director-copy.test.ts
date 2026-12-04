import { expect, it, vi } from "vitest";
import {
  ListObjectVersionsCommand,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3ServiceException,
  type S3Client,
} from "@aws-sdk/client-s3";
import { S3StorageAdapter } from "./s3-storage.adapter.js";
import { StorageObjectAlreadyExistsError } from "./storage.port.js";

const workspaceId = "8448b925-3e38-4455-9c33-91ce2302be5c";
const objectKey = "runs/text-evidence/attempt/arm/collections/id.json";
const fullKey = `${workspaceId}/${objectKey}`;
const location = { workspaceId, objectKey };

it("enforces director evidence publication once, without tagging pending objects", async () => {
  const send = vi.fn().mockRejectedValue(
    new S3ServiceException({
      name: "PreconditionFailed",
      $fault: "client",
      $metadata: { httpStatusCode: 412 },
    }),
  );
  const storage = new S3StorageAdapter({ send: send as S3Client["send"] }, "private");
  await expect(
    storage.putObject({
      ...location,
      body: Buffer.from("fixture"),
      contentType: "application/json",
      ifAbsent: true,
    }),
  ).rejects.toBeInstanceOf(StorageObjectAlreadyExistsError);
  const [command] = send.mock.calls[0]!;
  expect(command).toBeInstanceOf(PutObjectCommand);
  expect(command.input).toMatchObject({ Key: fullKey, IfNoneMatch: "*" });
  expect(command.input).not.toHaveProperty("Tagging");
});

it("applies lifecycle retention to exact current and noncurrent copies, not neighbors", async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce({
      Versions: [
        { Key: fullKey, VersionId: "current", IsLatest: true },
        { Key: fullKey, VersionId: "prior", IsLatest: false },
        { Key: fullKey + ".quarantined", VersionId: "preserve" },
        { Key: "other/" + fullKey, VersionId: "other" },
      ],
    })
    .mockResolvedValue({});
  const storage = new S3StorageAdapter({ send: send as S3Client["send"] }, "private");
  await storage.retireDirectorCopy(location);
  expect(send.mock.calls[0]?.[0]).toBeInstanceOf(ListObjectVersionsCommand);
  expect(send.mock.calls[0]?.[0].input).toMatchObject({ Prefix: fullKey });
  expect(send.mock.calls.slice(1).map(([command]) => command.input)).toEqual(
    ["prior", "current"].map((VersionId) => ({
      Bucket: "private",
      Key: fullKey,
      VersionId,
      Tagging: { TagSet: [{ Key: "rf-retention", Value: "director-applied" }] },
    })),
  );
  expect(
    send.mock.calls.slice(1).every(([command]) => command instanceof PutObjectTaggingCommand),
  ).toBe(true);
});
