import { randomUUID } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Database, WorkspaceContext } from "../identity/identity.types.js";
import { reserveNewUpload, writeAndPublishAsset } from "./asset-upload-write.js";
import type { AssetRecord } from "./asset.types.js";
import {
  configuredMaxAssetBytes,
  isUuid,
  validateRights,
  validateUploadMetadata,
  validateUploadPayload,
} from "./asset.validation.js";
import { STORAGE_PORT, type DirectUploadPort, type StoragePort } from "./storage/storage.port.js";

@Injectable()
export class AssetDirectUploadService {
  public constructor(
    @Inject("DATABASE") private readonly db: Database,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
  ) {}

  public async prepare(
    context: WorkspaceContext,
    input: {
      declaredMediaType: string;
      filename: string;
      byteSize: number;
      checksumSha256: string;
      rights: unknown;
    },
  ): Promise<{ uploadId: string; url: string; fields: Record<string, string> }> {
    const transfer = this.transfer(context);
    const data = validateUploadMetadata(input, configuredMaxAssetBytes());
    const rights = validateRights(input.rights);
    if (rights.ownership !== "USER_UPLOADED")
      throw new BadRequestException("User uploads must record ownership USER_UPLOADED");
    const uploadId = randomUUID();
    const form = await transfer.prepare({
      workspaceId: context.workspaceId,
      uploadId,
      contentType: data.mediaType,
      byteSize: data.byteSize,
    });
    await reserveNewUpload(this.db, context, data, rights, uploadId);
    return { uploadId, ...form };
  }

  public async complete(context: WorkspaceContext, uploadId: string): Promise<AssetRecord> {
    const transfer = this.transfer(context);
    if (!isUuid(uploadId)) throw new BadRequestException("uploadId must be a UUID");
    const where = {
      workspaceId: context.workspaceId,
      id: uploadId,
      createdByUserId: context.userId,
    };
    const pending = await this.db.asset.findFirst({ where });
    if (!pending) throw new NotFoundException("Upload not found");
    if (pending.status === "PUBLISHED") return pending;
    if (
      pending.status !== "PENDING" ||
      pending.version !== 1 ||
      pending.ownership !== "USER_UPLOADED" ||
      Date.now() - pending.createdAt.getTime() > 15 * 60_000
    )
      throw new ConflictException("Upload has expired or is not pending");
    const { byteSize, filename, checksumSha256 } = pending;
    if (
      !filename ||
      !checksumSha256 ||
      byteSize === null ||
      byteSize < 1 ||
      byteSize > configuredMaxAssetBytes()
    )
      throw new ConflictException("Pending upload metadata is not valid");
    const source = {
      workspaceId: context.workspaceId,
      uploadId,
      byteSize,
      contentType: pending.mediaType,
    };
    let body: Buffer;
    try {
      body = await transfer.read(source);
    } catch {
      // A concurrent completion can commit and remove staging after our initial read.
      const published = await this.db.asset.findFirst({ where: { ...where, status: "PUBLISHED" } });
      if (published) return published;
      throw new ConflictException("The staged upload is missing or incomplete");
    }
    const verified = validateUploadPayload(
      {
        body,
        filename,
        declaredMediaType: pending.mediaType,
      },
      configuredMaxAssetBytes(),
    );
    if (
      verified.byteSize !== pending.byteSize ||
      verified.checksumSha256 !== pending.checksumSha256
    )
      throw new ConflictException("Uploaded bytes do not match the declared size and checksum");
    const asset = await writeAndPublishAsset(this.db, this.storage, context, pending, body, true);
    await transfer.remove(source).catch(() => undefined);
    return asset;
  }

  private transfer(context: WorkspaceContext): DirectUploadPort {
    if (context.role !== "OWNER" && context.role !== "EDITOR")
      throw new ForbiddenException("Asset mutation requires owner or editor access");
    const transfer = this.storage.directUpload;
    if (!transfer) throw new ServiceUnavailableException("Direct asset uploads are not enabled");
    return transfer;
  }
}
