import { S3Client } from "@aws-sdk/client-s3";
import { expect, it } from "vitest";
import { S3DirectUpload } from "./s3-direct-upload.js";

it("gives the browser a short POST policy for one private key, exact size and media type", async () => {
  const s3 = new S3Client({
    region: "ap-south-1",
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
  });
  const adapter = new S3DirectUpload(s3, "reelfurnace-private-fixture");
  const workspaceId = "8448b925-3e38-4455-9c33-91ce2302be5c";
  const uploadId = "e7bb94e8-751f-43ed-9de5-5d7fc6b6e12c";
  const key = `${workspaceId}/uploads/${uploadId}`;
  try {
    const post = await adapter.prepare({
      workspaceId,
      uploadId,
      byteSize: 4_500_000,
      contentType: "video/mp4",
    });
    expect(new URL(post.url).protocol).toBe("https:");
    expect(post.fields).toMatchObject({ key, "Content-Type": "video/mp4" });
    const policy = JSON.parse(Buffer.from(post.fields.Policy!, "base64").toString()) as {
      expiration: string;
      conditions: unknown[];
    };
    expect(Date.parse(policy.expiration)).toBeLessThanOrEqual(Date.now() + 300_000);
    expect(policy.conditions).toEqual(
      expect.arrayContaining([
        { key },
        { bucket: "reelfurnace-private-fixture" },
        { "Content-Type": "video/mp4" },
        ["content-length-range", 4_500_000, 4_500_000],
      ]),
    );
  } finally {
    s3.destroy();
  }
});
