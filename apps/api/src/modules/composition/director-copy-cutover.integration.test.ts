import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GetObjectCommand,
  ListObjectVersionsCommand,
  PutObjectTaggingCommand,
  S3ServiceException,
  type S3Client,
} from "@aws-sdk/client-s3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalFilesystemStorageAdapter } from "../asset/storage/local-storage.adapter.js";
import { S3StorageAdapter } from "../asset/storage/s3-storage.adapter.js";
import { StorageObjectNotFoundError } from "../asset/storage/storage.port.js";
import { runsFixture } from "../runs/runs.fixture.js";
import { inventoryDirectorCopies } from "../usage-budget/text-director-copy-cutover.js";
import { narrator, nativeFor } from "./director-background.fixture.js";
import { bindMedia } from "./media-bindings.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("director preview copy inventory", () => {
  const fixture = runsFixture();
  afterEach(() => vi.unstubAllEnvs());

  it("retires only exactly matched, applied local copies and S3 versions", async () => {
    const t = await fixture.tenant("L2", 30, narrator, false);
    const provider = nativeFor(t);
    bindMedia(t, provider.native);
    const job = t.runs.job(t.context, t.run.id);
    await t.engine.process(job);
    await t.engine.process(job);
    provider.finish();
    await t.engine.process(job);
    const step = await provider.step();
    const result = await t.db.textAttemptEvidence.findFirstOrThrow({
      where: { attemptId: step.id, kind: "SUCCEEDED" },
    });
    const workspaceId = step.workspaceId;
    const location = {
      workspaceId,
      objectKey: `runs/text-evidence/${step.id}/${result.nonce}/collections/${randomUUID()}.json`,
    };
    const exact = Buffer.from(JSON.stringify({ kind: result.kind, data: result.data }));
    const extra = Buffer.from(JSON.stringify({ kind: "SUCCEEDED", data: { unmatched: true } }));
    // Simulate unreachable copies written by the old writer, with no cleanup token.
    const root = await mkdtemp(join(tmpdir(), "rf-director-cutover-"));
    const local = new LocalFilesystemStorageAdapter(root);
    const different = {
      ...location,
      objectKey: location.objectKey.replace(/[^/]+$/u, `${randomUUID()}.json`),
    };
    const quarantine = {
      ...location,
      objectKey: location.objectKey.replace(".json", ".quarantine-test.json"),
    };
    try {
      for (const [item, body] of [
        [location, exact],
        [different, extra],
        [quarantine, exact],
      ] as const)
        await local.putObject({ ...item, body, contentType: "application/json" });
      const options = { workspaceId, apply: true };
      expect(
        await inventoryDirectorCopies(t.db, local, { ...options, after: step.id }),
      ).toMatchObject({ matched: 0 });
      expect(await inventoryDirectorCopies(t.db, local, { ...options, apply: false })).toEqual({
        matched: 1,
        retained: 1,
        next: null,
      });
      expect(await local.getObject(location)).toEqual(exact);
      expect(await inventoryDirectorCopies(t.db, local, options)).toEqual({
        matched: 1,
        retained: 1,
        next: null,
      });
      await expect(local.getObject(location)).rejects.toBeInstanceOf(StorageObjectNotFoundError);
      expect(await local.getObject(different)).toEqual(extra);
      expect(await local.getObject(quarantine)).toEqual(exact);
      expect(await inventoryDirectorCopies(t.db, local, options)).toMatchObject({ matched: 0 });

      const Key = `${workspaceId}/${location.objectKey}`;
      const send = vi.fn(async (command: unknown) => {
        if (command instanceof ListObjectVersionsCommand) {
          if (command.input.Prefix?.includes("/collection-control/")) return { Versions: [] };
          if (command.input.VersionIdMarker === "previous")
            return { Versions: [{ Key, VersionId: "unmatched" }] };
          return {
            IsTruncated: true,
            NextKeyMarker: Key,
            NextVersionIdMarker: "previous",
            Versions: [
              { Key, VersionId: "current" },
              { Key, VersionId: "expired-before-read" },
              { Key, VersionId: "expired-before-tag" },
              { Key, VersionId: "previous" },
            ],
          };
        }
        if (
          (command instanceof GetObjectCommand &&
            command.input.VersionId === "expired-before-read") ||
          (command instanceof PutObjectTaggingCommand &&
            command.input.VersionId === "expired-before-tag")
        )
          throw new S3ServiceException({
            name: "NoSuchVersion",
            $fault: "client",
            $metadata: { httpStatusCode: 404 },
          });
        if (command instanceof GetObjectCommand)
          return {
            Body: {
              transformToByteArray: async (): Promise<Buffer> =>
                command.input.VersionId === "unmatched" ? extra : exact,
            },
          };
        if (command instanceof PutObjectTaggingCommand) return {};
        throw new Error("Unexpected S3 inventory operation");
      });
      const s3 = new S3StorageAdapter({ send: send as S3Client["send"] }, "private");
      expect(await inventoryDirectorCopies(t.db, s3, options)).toEqual({
        matched: 2,
        retained: 1,
        next: null,
      });
      expect(
        send.mock.calls.flatMap(([command]) =>
          command instanceof PutObjectTaggingCommand ? [command.input.VersionId] : [],
        ),
      ).toEqual(["current", "expired-before-tag", "previous"]);
      for (const failure of [
        new S3ServiceException({
          name: "AccessDenied",
          $fault: "client",
          $metadata: { httpStatusCode: 403 },
        }),
        new Error("storage transport failed"),
      ]) {
        const failed = new S3StorageAdapter(
          {
            send: vi.fn(async (cmd: unknown) => {
              if (cmd instanceof PutObjectTaggingCommand) throw failure;
              return send(cmd);
            }) as S3Client["send"],
          },
          "private",
        );
        await expect(inventoryDirectorCopies(t.db, failed, options)).rejects.toBe(failure);
      }
      expect(provider.post).toHaveBeenCalledOnce();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
