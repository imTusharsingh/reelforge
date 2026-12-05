import { describe, expect, it, vi } from "vitest";
import { runsFixture } from "../runs/runs.fixture.js";
import { AssetDirectUploadService } from "./asset-direct-upload.service.js";
import { sha256Hex } from "./storage/checksum.js";

const sample = Buffer.alloc(4_500_000, 10);
Buffer.from([255, 216, 255]).copy(sample);
const wrongBytes = Buffer.from(sample);
wrongBytes[wrongBytes.length - 1] = 11;
const metadata = {
  declaredMediaType: "image/jpeg",
  filename: "portrait.jpg",
  byteSize: sample.length,
  checksumSha256: sha256Hex(sample),
  rights: {
    ownership: "USER_UPLOADED",
    rightsHolder: "Fixture owner",
    licenseType: "Original",
    rightsAttested: true,
  },
};

describe.skipIf(!process.env.DATABASE_URL)("direct asset upload with scoped completion", () => {
  const { tenant } = runsFixture();

  it("publishes only the verified staged bytes and retries without making a duplicate asset", async () => {
    const t = await tenant();
    const foreign = await tenant();
    const prepare = vi.fn().mockResolvedValue({ url: "https://fixture.invalid", fields: {} });
    const read = vi.fn().mockResolvedValueOnce(wrongBytes).mockResolvedValue(sample);
    const remove = vi.fn().mockResolvedValue(undefined);
    const storage = Object.assign(t.storage, { directUpload: { prepare, read, remove } });
    const service = new AssetDirectUploadService(t.db, storage);
    await expect(service.prepare({ ...t.context, role: "VIEWER" }, metadata)).rejects.toMatchObject(
      { status: 403 },
    );
    expect(prepare).not.toHaveBeenCalled();

    const { uploadId } = await service.prepare(t.context, metadata);
    await expect(service.complete(foreign.context, uploadId)).rejects.toMatchObject({
      status: 404,
    });
    expect(read).not.toHaveBeenCalled();
    await expect(service.complete(t.context, uploadId)).rejects.toThrow("size and checksum");
    const where = { workspaceId: t.context.workspaceId, id: uploadId };
    expect(await t.db.asset.findFirstOrThrow({ where })).toMatchObject({ status: "PENDING" });

    const first = await service.complete(t.context, uploadId);
    expect(first).toMatchObject({
      id: uploadId,
      status: "PUBLISHED",
      checksumSha256: metadata.checksumSha256,
    });
    expect(
      await storage.getObject({ workspaceId: t.context.workspaceId, objectKey: first.objectKey }),
    ).toEqual(sample);
    await expect(service.complete(t.context, uploadId)).resolves.toMatchObject({
      id: uploadId,
      status: "PUBLISHED",
    });
    expect(await t.db.asset.count({ where })).toBe(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("returns the published asset when a concurrent completion removed staging", async () => {
    const t = await tenant();
    const reading = Promise.withResolvers<void>();
    const removed = Promise.withResolvers<void>();
    const prepare = vi.fn().mockResolvedValue({ url: "https://fixture.invalid", fields: {} });
    const read = vi
      .fn<() => Promise<Buffer>>()
      .mockImplementationOnce(async () => {
        reading.resolve();
        await removed.promise;
        throw new Error("staging removed by the other completion");
      })
      .mockResolvedValue(sample);
    const remove = vi.fn(async (): Promise<void> => {
      removed.resolve();
    });
    const storage = Object.assign(t.storage, { directUpload: { prepare, read, remove } });
    const service = new AssetDirectUploadService(t.db, storage);
    const { uploadId } = await service.prepare(t.context, metadata);
    const waiting = service.complete(t.context, uploadId);
    await reading.promise;
    const first = await service.complete(t.context, uploadId);
    await expect(waiting).resolves.toEqual(first);
    expect(sha256Hex(await storage.getObject(first))).toBe(metadata.checksumSha256);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("denies oversized metadata and refuses direct transfer when the backend is disabled", async () => {
    const t = await tenant();
    const prepare = vi.fn();
    const storage = Object.assign(t.storage, {
      directUpload: { prepare, read: vi.fn(), remove: vi.fn() },
    });
    const service = new AssetDirectUploadService(t.db, storage);
    await expect(
      service.prepare(t.context, { ...metadata, byteSize: Number.MAX_SAFE_INTEGER }),
    ).rejects.toMatchObject({ status: 400 });
    expect(prepare).not.toHaveBeenCalled();
    Reflect.deleteProperty(storage, "directUpload");
    await expect(service.prepare(t.context, metadata)).rejects.toMatchObject({ status: 503 });
  });
});
