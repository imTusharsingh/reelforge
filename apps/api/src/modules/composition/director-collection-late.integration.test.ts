import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StorageObjectNotFoundError } from "../asset/storage/storage.port.js";
import { runsFixture } from "../runs/runs.fixture.js";
import {
  authorizeDirectorCollection,
  readDirectorRecord,
  startDirectorCollection,
  stopDirectorReader,
} from "../usage-budget/text-director-intent.js";
import * as delivery from "../usage-budget/text-attempt-delivery.js";
import * as intent from "../usage-budget/text-director-intent.js";
import { inventoryDirectorCopies } from "../usage-budget/text-director-copy-cutover.js";
import { recoverDirectorCollectionSpool } from "../usage-budget/text-director-collection.js";
import { googleId } from "./director-background.fixture.js";
import {
  acceptedDirector,
  confirmOnce,
  delayFirstResult,
  expired,
  makeLateWatchDue,
  proveExit,
  terminal,
  workRow,
  workWhere,
} from "./director-collection-late.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("director result control and late recovery", () => {
  const fixture = runsFixture();
  afterEach(() => vi.unstubAllEnvs());

  it("drains a completed foreign API read despite failed DB finalization", async () => {
    const f = await acceptedDirector(fixture);
    const { t, provider, step, armNonce } = f;
    provider.read.mockRejectedValueOnce(expired());
    await t.planning.recoverText(t.context);
    const execute = vi.spyOn(t.db, "$executeRaw");
    const writes = vi.spyOn(t.artifacts, "writeTextSpool");
    let foreignId: string | undefined;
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
              reader: {
                incarnation: randomUUID(),
                pid: process.pid,
                platform: process.platform,
              },
            },
          },
        },
      });
      execute.mockRejectedValueOnce(new Error("finalization connection lost"));
      writes.mockRejectedValueOnce(new Error("initial ack PUT timeout"));
      return { status: "pending" };
    });
    try {
      await t.runs.probeHeldDirector!(t.context, t.run.id, step.id);
    } finally {
      execute.mockRestore();
      writes.mockRestore();
    }
    expect((await workRow(f)).directorCollections).toEqual([foreignId]);
    const ack = `runs/text-evidence/${step.id}/${armNonce}/collection-control/${foreignId}.json`;
    expect((await t.artifacts.readTextSpool(t.context, ack)).toString()).toBe("unwritten");
    provider.read.mockResolvedValueOnce(terminal());
    await t.runs.probeHeldDirector!(t.context, t.run.id, step.id);
    await expect(t.control.abandonTerminalText(t.context, t.run.id, step.id)).rejects.toThrow();

    await t.engine.recover({ settlementsOnly: true });
    await confirmOnce(f);
    await t.engine.recover({ settlementsOnly: true });
    const reads = vi.spyOn(t.artifacts, "readTextSpool");
    await t.engine.recover({ settlementsOnly: true });
    expect(reads).not.toHaveBeenCalled();
    expect(provider.read.mock.calls.map(([id]) => id)).toEqual([googleId, googleId, googleId]);
    expect(provider.post).toHaveBeenCalledOnce();
  });

  it("accepts the exact foreign reader handoff when the result PUT fails and the terminal ingest loses its commit reply", async () => {
    const f = await acceptedDirector(fixture);
    const { t, provider, step } = f;
    provider.read.mockRejectedValueOnce(expired());
    await t.planning.recoverText(t.context);
    let id = "";
    provider.read.mockImplementationOnce(async () => {
      const row = await workRow(f);
      id = row.directorCollections[0]!;
      await t.db.textRecoveryWork.update({
        where: workWhere(f),
        data: {
          directorReaderIdentities: {
            [id]: {
              ...readDirectorRecord(id, row.directorReaderIdentities),
              reader: { incarnation: randomUUID(), pid: process.pid, platform: process.platform },
            },
          },
        },
      });
      return terminal();
    });
    const ingest = delivery.ingestTextObservation;
    const write = t.artifacts.writeTextSpool.bind(t.artifacts);
    const copy = vi.spyOn(t.artifacts, "writeTextSpool").mockImplementation(async (...args) => {
      if (args[1].includes("/collections/")) throw new Error("Result PUT failed");
      return write(...args);
    });
    const lost = vi
      .spyOn(delivery, "ingestTextObservation")
      .mockImplementationOnce(async (...args) => {
        await ingest(...args);
        throw new Error("Commit reply lost");
      });
    try {
      await t.runs.probeHeldDirector!(t.context, t.run.id, step.id);
      expect(lost.mock.calls[0]?.[5]).toBe(id);
      expect(copy.mock.calls.some(([, key]) => key.endsWith(`/collections/${id}.json`))).toBe(true);
    } finally {
      lost.mockRestore();
      copy.mockRestore();
    }
    expect(await workRow(f)).toMatchObject({
      directorCollections: [],
      directorCollectionCleanup: [id],
    });
    await t.engine.recover({ settlementsOnly: true });
    await confirmOnce(f);
    await t.engine.recover({ settlementsOnly: true });
    expect(provider.post).toHaveBeenCalledOnce();
    expect(await t.db.textRecoveryWork.count({ where: { attemptId: step.id } })).toBe(0);
  });

  it.each(["promoted", "prepared", "already finalized"] as const)(
    "reconciles an unacknowledged authorization and failed finish when the token is %s",
    async (outcome) => {
      const f = await acceptedDirector(fixture);
      const { t, step, armNonce, provider } = f;
      provider.read.mockRejectedValueOnce(expired());
      await t.planning.recoverText(t.context);
      const authorize = intent.authorizeDirectorCollection;
      const finish = intent.finishDirectorCollection;
      let id = "";
      vi.spyOn(intent, "authorizeDirectorCollection").mockImplementationOnce(async (...args) => {
        id = args[4];
        if (outcome !== "prepared") {
          await authorize(...args);
          const record = readDirectorRecord(id, (await workRow(f)).directorReaderIdentities);
          await t.db.textRecoveryWork.update({
            where: workWhere(f),
            data: {
              directorReaderIdentities: {
                [id]: {
                  ...record,
                  reader: {
                    incarnation: randomUUID(),
                    pid: process.pid,
                    platform: process.platform,
                  },
                },
              },
            },
          });
        }
        throw new Error("authorization connection lost");
      });
      vi.spyOn(intent, "finishDirectorCollection").mockImplementationOnce(async (...args) => {
        if (outcome === "already finalized") await finish(...args);
        throw new Error("finish connection lost");
      });
      try {
        await t.runs.probeHeldDirector!(t.context, t.run.id, step.id);
      } finally {
        vi.restoreAllMocks();
      }
      expect(provider.read).toHaveBeenCalledOnce();
      const key = `runs/text-evidence/${step.id}/${armNonce}/collection-control/${id}.json`;
      expect((await t.artifacts.readTextSpool(t.context, key)).toString()).toBe("unwritten");
      if (outcome === "prepared") {
        const page = { workspaceId: step.workspaceId, apply: false };
        const preview = await inventoryDirectorCopies(t.db, t.storage, page);
        expect(preview).toMatchObject({ matched: 1, preparations: 1, retained: 0 });
        expect((await workRow(f)).preparedDirectorCollections).toContain(id);
        expect(await inventoryDirectorCopies(t.db, t.storage, { ...page, apply: true })).toEqual(
          preview,
        );
        expect((await workRow(f)).preparedDirectorCollections).not.toContain(id);
      }
      provider.read.mockResolvedValueOnce(terminal());
      await t.runs.probeHeldDirector!(t.context, t.run.id, step.id);
      await t.engine.recover({ settlementsOnly: true });
      await confirmOnce(f);
      await inventoryDirectorCopies(t.db, t.storage, {
        workspaceId: step.workspaceId,
        apply: true,
      });
      await expect(t.artifacts.readTextSpool(t.context, key)).rejects.toBeInstanceOf(
        StorageObjectNotFoundError,
      );
      expect(provider.post).toHaveBeenCalledOnce();
      expect(provider.read).toHaveBeenCalledTimes(2);
    },
  );

  it("settles a result PUT already issued before exit, even after owner confirmation and provider 410", async () => {
    const f = await acceptedDirector(fixture);
    const { t, provider, step, armNonce } = f;
    provider.finish();
    const handedOff = Promise.withResolvers<string>();
    const finishPut = Promise.withResolvers<void>();
    const write = t.artifacts.writeTextSpool.bind(t.artifacts);
    const markerPending = Promise.withResolvers<string>();
    const publishMarker = Promise.withResolvers<void>();
    const delayed = delayFirstResult(write, handedOff, finishPut);
    const spy = vi.spyOn(t.artifacts, "writeTextSpool").mockImplementation(async (...args) => {
      if (args[1].includes("/collection-control/") && args[2].toString() === "started") {
        markerPending.resolve(args[1]);
        await publishMarker.promise;
      }
      await delayed(...args);
    });
    const original = t.planning.recoverText(t.context);
    let id: string;
    try {
      const marker = await Promise.race([
        markerPending.promise,
        original.then(() => {
          throw new Error("Reader never reached its marker");
        }),
      ]);
      id = marker.split("/").at(-1)!.slice(0, -5);
      const read = t.artifacts.readTextSpool.bind(t.artifacts);
      const negative = vi
        .spyOn(t.artifacts, "readTextSpool")
        .mockImplementation(async (...args) => {
          try {
            return await read(...args);
          } catch (error) {
            if (args[1] === marker && error instanceof StorageObjectNotFoundError) {
              publishMarker.resolve();
              await handedOff.promise;
              stopDirectorReader(id);
            }
            throw error;
          }
        });
      try {
        await recoverDirectorCollectionSpool(f.access, t.context, step, armNonce, await workRow(f));
      } finally {
        negative.mockRestore();
      }
      const key = await handedOff.promise;
      expect((await workRow(f)).directorCollections).toContain(id);
      await proveExit(f, id);
      provider.read.mockRejectedValueOnce(expired());
      await t.engine.recover({ settlementsOnly: true });
      await expect(t.artifacts.readTextSpool(t.context, key)).rejects.toBeInstanceOf(
        StorageObjectNotFoundError,
      ); // Exit never writes into the result slot.
      expect(readDirectorRecord(id, (await workRow(f)).directorReaderIdentities)).toMatchObject({
        lateReceiptOnly: true,
      });
      provider.read.mockResolvedValueOnce(terminal());
      await t.runs.probeHeldDirector!(t.context, t.run.id, step.id);
      await confirmOnce(f);
      provider.read.mockRejectedValue(expired());
      await makeLateWatchDue(f, id);
      await t.engine.recover({ settlementsOnly: true });
      const dormant = await workRow(f);
      expect(dormant.dormant).toBe(true);
      const version = (): Promise<Array<{ version: string }>> =>
        t.db.$queryRaw<
          Array<{ version: string }>
        >`SELECT xmin::text AS version FROM text_recovery_work WHERE attempt_id = ${step.id}::uuid`;
      const parkedVersion = await version();
      const reads = vi.spyOn(t.artifacts, "readTextSpool");
      try {
        for (let i = 0; i < 3; i++) await t.engine.recover({ settlementsOnly: true });
        expect(reads).not.toHaveBeenCalled();
        expect(await version()).toEqual(parkedVersion);
      } finally {
        reads.mockRestore();
      }
    } finally {
      publishMarker.resolve();
      finishPut.resolve();
      await original;
      spy.mockRestore();
    }
    await inventoryDirectorCopies(t.db, t.storage, { workspaceId: step.workspaceId, apply: true });
    await t.engine.recover({ settlementsOnly: true });
    await t.engine.recover({ settlementsOnly: true });
    await confirmOnce(f);
    expect(await provider.step()).toMatchObject({
      id: step.id,
      providerJobId: googleId,
      costMinor: 17,
      output: { output: expect.any(Array), usage: { output_tokens: 15 } },
    });
    expect(await t.store.get(t.context, t.run.id)).toMatchObject({ state: "CANCELED" });
    expect(
      await t.db.textAttemptEvidence.count({
        where: { attemptId: step.id, nonce: armNonce, kind: "SUCCEEDED" },
      }),
    ).toBe(1);
    expect(await t.db.textRecoveryWork.count({ where: { attemptId: step.id } })).toBe(0);
    expect(provider.read.mock.calls.map(([providerId]) => providerId)).toEqual([
      googleId,
      googleId,
      googleId,
    ]);
    expect(provider.post).toHaveBeenCalledOnce();
  });

  it("retires the control for a quarantined result and keeps a pending reader's marker", async () => {
    const f = await acceptedDirector(fixture);
    const { t, step, armNonce, access } = f;
    const invalid = await startDirectorCollection(t.db, t.context, step, armNonce);
    const pending = await startDirectorCollection(t.db, t.context, step, armNonce);
    await authorizeDirectorCollection(t.db, t.context, step, armNonce, invalid);
    await authorizeDirectorCollection(t.db, t.context, step, armNonce, pending);
    const root = `runs/text-evidence/${step.id}/${armNonce}`;
    const body = Buffer.from("invalid");
    const control = (id: string): string => `${root}/collection-control/${id}.json`;
    try {
      for (const id of [invalid, pending])
        await t.artifacts.writeTextSpool(
          t.context,
          control(id),
          Buffer.from("started"),
          false,
          true,
        );
      await t.artifacts.writeTextSpool(
        t.context,
        `${root}/collections/${invalid}.json`,
        body,
        false,
        true,
      );
      await recoverDirectorCollectionSpool(access, t.context, step, armNonce, await workRow(f));
      expect((await workRow(f)).directorCollections).toEqual([pending]);
      await inventoryDirectorCopies(t.db, t.storage, {
        workspaceId: step.workspaceId,
        apply: true,
      });
      await expect(t.artifacts.readTextSpool(t.context, control(invalid))).rejects.toBeInstanceOf(
        StorageObjectNotFoundError,
      );
      expect((await t.artifacts.readTextSpool(t.context, control(pending))).toString()).toBe(
        "started",
      );
      const digest = createHash("sha256").update(body).digest("hex");
      expect(
        await t.artifacts.readTextSpool(
          t.context,
          `${root}/collections/${invalid}.quarantine-${digest}.json`,
        ),
      ).toEqual(body);
    } finally {
      stopDirectorReader(invalid);
      stopDirectorReader(pending);
    }
  });

  it("caps the readers visited within one attempt and rotates past unresolved head tokens", async () => {
    const f = await acceptedDirector(fixture);
    const { t, step, armNonce, provider } = f;
    provider.read.mockRejectedValueOnce(expired());
    await t.planning.recoverText(t.context);
    const ids: string[] = [];
    try {
      for (let i = 0; i < 5; i++) {
        const id = await startDirectorCollection(t.db, t.context, step, armNonce);
        await authorizeDirectorCollection(t.db, t.context, step, armNonce, id);
        ids.push(id);
      }
      const spool = vi.spyOn(t.artifacts, "readTextSpool");
      const probed = (): string[] =>
        Array.from(
          new Set(spool.mock.calls.flatMap(([, key]) => ids.filter((id) => key.includes(id)))),
        );
      for (const expected of [
        [0, 1],
        [2, 3],
        [0, 4],
      ]) {
        spool.mockClear();
        await t.engine.recover({ settlementsOnly: true });
        expect(probed().sort()).toEqual(expected.map((i) => ids[i]!).sort());
      }
    } finally {
      for (const id of ids) stopDirectorReader(id);
    }
    expect(provider.read).toHaveBeenCalledOnce();
  });
});
