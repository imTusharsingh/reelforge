import { afterEach, describe, expect, it, vi } from "vitest";
import { StorageObjectNotFoundError } from "../asset/storage/storage.port.js";
import { runsFixture } from "../runs/runs.fixture.js";
import * as delivery from "../usage-budget/text-attempt-delivery.js";
import { readDirectorCleanup } from "../usage-budget/text-director-cleanup-state.js";
import { inventoryDirectorCopies } from "../usage-budget/text-director-copy-cutover.js";
import * as intent from "../usage-budget/text-director-intent.js";
import {
  authorizeDirectorCollection,
  startDirectorCollection,
  stopDirectorReader,
} from "../usage-budget/text-director-intent.js";
import {
  acceptedDirector,
  confirmOnce,
  expired,
  terminal,
  workRow,
} from "./director-collection-late.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("director cleanup and inventory", () => {
  const fixture = runsFixture();
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    { point: "denied before control PUT", wroteControl: false, denied: true, failures: 1 },
    { point: "lost control ACK", wroteControl: true, denied: true, failures: 1 },
    { point: "transient control failure", wroteControl: false, denied: false, failures: 3 },
  ])(
    "settles a DB-only result and parks cleanup after $point without touching its result key",
    async ({ wroteControl, denied, failures }) => {
      const f = await acceptedDirector(fixture);
      const { t, provider, step, armNonce } = f;
      provider.read.mockRejectedValueOnce(expired());
      await t.planning.recoverText(t.context);
      const root = `runs/text-evidence/${step.id}/${armNonce}`;
      const sibling = await startDirectorCollection(t.db, t.context, step, armNonce);
      await authorizeDirectorCollection(t.db, t.context, step, armNonce, sibling);
      const siblingControl = `${root}/collection-control/${sibling}.json`;
      await t.artifacts.writeTextSpool(
        t.context,
        siblingControl,
        Buffer.from("unwritten"),
        false,
        true,
      );
      stopDirectorReader(sibling);

      let id = "";
      provider.read.mockImplementationOnce(async () => {
        const row = await workRow(f);
        id = row.directorCollections.find((reader) => reader !== sibling)!;
        return terminal();
      });
      const keyFor = (section: string): string => `${root}/${section}/${id}.json`;
      const failure = denied
        ? Object.assign(new Error("storage denied"), { name: "AccessDenied" })
        : new Error("storage temporarily unavailable");
      const read = t.artifacts.readTextSpool.bind(t.artifacts);
      const write = t.artifacts.writeTextSpool.bind(t.artifacts);
      const ingest = delivery.ingestTextObservation;
      let available = false;
      const reads = vi.spyOn(t.artifacts, "readTextSpool").mockImplementation(async (...args) => {
        if (!available && args[1] === keyFor("collection-control")) throw failure;
        return read(...args);
      });
      const writes = vi.spyOn(t.artifacts, "writeTextSpool").mockImplementation(async (...args) => {
        if (!available && args[1] === keyFor("collection-control")) {
          if (wroteControl) await write(...args);
          throw failure;
        }
        return write(...args);
      });
      const lost = vi
        .spyOn(delivery, "ingestTextObservation")
        .mockImplementationOnce(async (...args) => {
          await ingest(...args);
          throw new Error("Terminal ingest commit reply lost");
        });
      try {
        await t.runs.probeHeldDirector!(t.context, t.run.id, step.id);
        expect(lost.mock.calls[0]?.slice(5)).toEqual([id, "control-only"]);
        expect(await workRow(f)).toMatchObject({
          directorCollections: [sibling],
          directorCollectionCleanup: [id],
        });
        for (let i = 0; i < failures + 2; i++) await t.engine.recover({ settlementsOnly: true });
        const parked = await workRow(f);
        expect(parked).toMatchObject({
          directorCollections: [],
          directorCollectionCleanup: [id],
          dormant: true,
        });
        expect(readDirectorCleanup(id, parked.directorReaderIdentities)).toMatchObject({
          disposition: "control-only",
          failures,
          parked: true,
        });
        await expect(read(t.context, siblingControl)).rejects.toBeInstanceOf(
          StorageObjectNotFoundError,
        );
        await confirmOnce(f);
        await t.engine.recover({ settlementsOnly: true });
        const version = (): Promise<Array<{ version: string }>> => t.db.$queryRaw<
          Array<{ version: string }>
        >`
          SELECT xmin::text AS version FROM text_recovery_work WHERE attempt_id = ${step.id}::uuid
        `;
        const before = await version();
        const readCount = reads.mock.calls.length;
        const writeCount = writes.mock.calls.length;
        for (let i = 0; i < 3; i++) await t.engine.recover({ settlementsOnly: true });
        expect(reads).toHaveBeenCalledTimes(readCount);
        expect(writes).toHaveBeenCalledTimes(writeCount);
        expect(await version()).toEqual(before);
        const terminalKind = {
          attemptId: step.id,
          nonce: armNonce,
          kind: "DIRECTOR_ENDED",
        } as const;
        expect(await t.db.textAttemptEvidence.count({ where: terminalKind })).toBe(1);

        available = true;
        if (!wroteControl)
          await expect(read(t.context, keyFor("collection-control"))).rejects.toBeInstanceOf(
            StorageObjectNotFoundError,
          );
        const page = { workspaceId: step.workspaceId, apply: false };
        const preview = await inventoryDirectorCopies(t.db, t.storage, page);
        expect(preview.cleanupRetries).toBe(1);
        expect(await version()).toEqual(before);
        expect(await inventoryDirectorCopies(t.db, t.storage, { ...page, apply: true })).toEqual(
          preview,
        );
        expect((await workRow(f)).dormant).toBe(false);
        await t.engine.recover({ settlementsOnly: true });
        await t.engine.recover({ settlementsOnly: true });
        expect(await t.db.textRecoveryWork.count({ where: { attemptId: step.id } })).toBe(0);
        expect(await t.db.textAttemptEvidence.count({ where: terminalKind })).toBe(1);
        await confirmOnce(f);
        expect(reads.mock.calls.some(([, key]) => key === keyFor("collections"))).toBe(false);
        expect(writes.mock.calls.some(([, key]) => key === keyFor("collections"))).toBe(false);
        expect(provider.post).toHaveBeenCalledOnce();
      } finally {
        lost.mockRestore();
        reads.mockRestore();
        writes.mockRestore();
      }
    },
  );

  it("inventories only the exact unwritten preparation and preserves promoted and cleanup tokens", async () => {
    const f = await acceptedDirector(fixture);
    const { t, step, armNonce } = f;
    const prepared = await startDirectorCollection(t.db, t.context, step, armNonce);
    const promoted = await startDirectorCollection(t.db, t.context, step, armNonce);
    const pendingCleanup = await startDirectorCollection(t.db, t.context, step, armNonce);
    await authorizeDirectorCollection(t.db, t.context, step, armNonce, promoted);
    await authorizeDirectorCollection(t.db, t.context, step, armNonce, pendingCleanup);
    await intent.finishDirectorCollection(t.db, t.context, step, pendingCleanup, "control-only");
    stopDirectorReader(pendingCleanup);
    const control = (id: string): string =>
      `runs/text-evidence/${step.id}/${armNonce}/collection-control/${id}.json`;
    try {
      for (const id of [prepared, promoted, pendingCleanup])
        await t.artifacts.writeTextSpool(
          t.context,
          control(id),
          Buffer.from("unwritten"),
          false,
          true,
        );
      const page = { workspaceId: step.workspaceId, apply: false };
      const preview = await inventoryDirectorCopies(t.db, t.storage, page);
      expect(preview).toEqual({ matched: 1, retained: 2, preparations: 1, next: null });
      expect((await workRow(f)).preparedDirectorCollections).toEqual([prepared]);
      expect(await inventoryDirectorCopies(t.db, t.storage, { ...page, apply: true })).toEqual(
        preview,
      );
      expect(await workRow(f)).toMatchObject({
        preparedDirectorCollections: [],
        directorCollections: [promoted],
        directorCollectionCleanup: [pendingCleanup],
      });
      await expect(t.artifacts.readTextSpool(t.context, control(prepared))).rejects.toBeInstanceOf(
        StorageObjectNotFoundError,
      );
      for (const id of [promoted, pendingCleanup])
        expect((await t.artifacts.readTextSpool(t.context, control(id))).toString()).toBe(
          "unwritten",
        );
    } finally {
      stopDirectorReader(promoted);
    }
  });
});
