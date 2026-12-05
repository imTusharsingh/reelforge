import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { StorageObjectNotFoundError } from "../asset/storage/storage.port.js";
import { runsFixture } from "../runs/runs.fixture.js";
import { readDirectorRecord } from "../usage-budget/text-director-intent.js";
import { googleId } from "./director-background.fixture.js";
import {
  acceptedDirector,
  confirmOnce,
  expired,
  terminal,
  workRow,
  workWhere,
} from "./director-collection-late.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("director reader finalization recovery", () => {
  const fixture = runsFixture();

  it("finishes a live foreign reader after DB finalization and both marker PUTs fail", async () => {
    const f = await acceptedDirector(fixture);
    const { t, provider, step, armNonce } = f;
    provider.read.mockRejectedValueOnce(expired());
    await t.planning.recoverText(t.context);
    const execute = vi.spyOn(t.db, "$executeRaw");
    const writes = vi.spyOn(t.artifacts, "writeTextSpool");
    let foreignId = "";
    provider.read.mockImplementationOnce(async () => {
      const row = await workRow(f);
      foreignId = row.directorCollections[0]!;
      const record = readDirectorRecord(foreignId, row.directorReaderIdentities);
      await t.db.textRecoveryWork.update({
        where: workWhere(f),
        data: {
          directorReaderIdentities: {
            [foreignId]: {
              ...record,
              reader: { incarnation: randomUUID(), pid: process.pid, platform: process.platform },
            },
          },
        },
      });
      execute.mockRejectedValue(new Error("finalization connection lost"));
      writes
        .mockRejectedValueOnce(new Error("initial ack PUT timeout"))
        .mockRejectedValueOnce(new Error("retry ack PUT timeout"));
      return { status: "pending" };
    });
    try {
      await t.runs.probeHeldDirector!(t.context, t.run.id, step.id);
      expect((await workRow(f)).directorCollections).toEqual([foreignId]);
      const ack = `runs/text-evidence/${step.id}/${armNonce}/collection-control/${foreignId}.json`;
      expect(writes.mock.calls.map(([, key]) => key)).toEqual([ack, ack]);
      await expect(t.artifacts.readTextSpool(t.context, ack)).rejects.toBeInstanceOf(
        StorageObjectNotFoundError,
      );
    } finally {
      execute.mockRestore();
      writes.mockRestore();
    }
    await vi.waitFor(
      async () =>
        expect(await workRow(f)).toMatchObject({
          directorCollections: [],
          directorCollectionCleanup: [foreignId],
        }),
      { timeout: 5000 },
    );
    provider.read.mockResolvedValueOnce(terminal());
    await t.runs.probeHeldDirector!(t.context, t.run.id, step.id);
    await confirmOnce(f);
    await t.engine.recover({ settlementsOnly: true });
    const reads = vi.spyOn(t.artifacts, "readTextSpool");
    await t.engine.recover({ settlementsOnly: true });
    expect(reads).not.toHaveBeenCalled();
    expect(provider.read.mock.calls.map(([id]) => id)).toEqual([googleId, googleId, googleId]);
    expect(provider.post).toHaveBeenCalledOnce();
  });
});
