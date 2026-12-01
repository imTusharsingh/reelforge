import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { workspaceObjectKey } from "./storage-path.js";
import type { DirectUpload, DirectUploadPort } from "./storage.port.js";

export class S3DirectUpload implements DirectUploadPort {
  public constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {}

  public async prepare(input: DirectUpload): ReturnType<DirectUploadPort["prepare"]> {
    const { Bucket, Key } = this.location(input);
    return createPresignedPost(this.client, {
      Bucket,
      Key,
      Expires: 300,
      Fields: { "Content-Type": input.contentType },
      Conditions: [
        { "Content-Type": input.contentType },
        ["content-length-range", input.byteSize, input.byteSize],
      ],
    });
  }

  public async read(input: DirectUpload): Promise<Buffer> {
    const location = this.location(input);
    const head = await this.client.send(new HeadObjectCommand(location));
    if (head.ContentLength !== input.byteSize || !head.ETag)
      throw new Error("Staged upload size differs from the declared size");
    const end = input.byteSize - 1;
    const object = await this.client.send(
      new GetObjectCommand({
        ...location,
        IfMatch: head.ETag,
        Range: `bytes=0-${end}`,
      }),
    );
    if (!object.Body) throw new Error("Staged upload has no body");
    const bytes = Buffer.from(await object.Body.transformToByteArray());
    if (
      object.ContentRange !== `bytes 0-${end}/${input.byteSize}` ||
      bytes.length !== input.byteSize
    )
      throw new Error("Staged upload range differs from the declared size");
    return bytes;
  }

  public async remove(input: DirectUpload): Promise<void> {
    await this.client.send(new DeleteObjectCommand(this.location(input)));
  }

  private location(input: DirectUpload): { Bucket: string; Key: string } {
    return {
      Bucket: this.bucket,
      Key: workspaceObjectKey(input.workspaceId, `uploads/${input.uploadId}`),
    };
  }
}
