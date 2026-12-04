import { readFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { runsFixture } from "./runs.fixture.js";
import {
  invocation,
  runtimeFixture,
  snapshot,
  socketReset,
} from "./text-attempt-runtime.fixture.js";
import type { Tenant } from "./runs.fixture.js";

const fixture = runsFixture();
afterEach(() => vi.unstubAllEnvs());

it.skipIf(!process.env.DATABASE_URL)(
  "bootstraps a raw late rejection from a settled retired arm once",
  async () => {
    const { t, accounts, step } = await runtimeFixture(fixture);
    const transport = vi.fn(socketReset());
    await expect(
      accounts.dispatchTextAttempt(t.context, step, invocation(step, transport)),
    ).rejects.toThrow();
    await t.control.cancel(t.context, step.runId);
    await t.control.abandonTerminalText(t.context, step.runId, step.id);
    const before = await snapshot(t, step);
    const nonce = before.journal.find(({ kind }) => kind === "ARMED")?.nonce;
    expect(nonce).toBeTruthy();
    expect(before.journal.map(({ kind }) => kind)).toEqual(
      expect.arrayContaining(["OWNER_CONFIRMED", "SENDER_RETIRED"]),
    );
    expect(before.projection).toMatchObject({
      netMinor: 7,
      appliedSequence: before.journal.length,
    });

    await t.db.textRecoveryWork.deleteMany({ where: { attemptId: step.id } });
    // Run the preceding storage-only writer, not writeTextSpool's new database signal.
    await t.storage.putObject({
      workspaceId: t.context.workspaceId,
      objectKey: `runs/text-evidence/${step.id}/${nonce}/REJECTED.json`,
      contentType: "application/json",
      body: Buffer.from(
        JSON.stringify({
          kind: "REJECTED",
          data: { dispatchKey: step.idempotencyKey, httpStatus: 401, code: "UNAUTHENTICATED" },
        }),
      ),
    });
    expect(await t.db.textRecoveryWork.count({ where: { attemptId: step.id } })).toBe(0);
    await bootstrapTenant(t);
    expect(await t.db.textRecoveryWork.findFirst({ where: { attemptId: step.id } })).toMatchObject({
      hasSpool: true,
    });
    await t.engine.recover();
    await t.engine.recover();
    const settled = await snapshot(t, step);
    expect(settled.journal.filter(({ kind }) => kind === "REJECTED")).toHaveLength(1);
    expect(settled.projection).toMatchObject({ netMinor: 0, grossMinor: 0, reservedMinor: 0 });
    expect(settled.reservations).toMatchObject([{ committedMinor: 0n }]);
    expect(settled.budget).toMatchObject({ spentMinor: 0, reservedMinor: 0 });
    const reads = vi.spyOn(t.artifacts, "readTextSpool");
    await t.engine.recover();
    expect(reads).not.toHaveBeenCalled();
    expect(await snapshot(t, step)).toEqual(settled);
    expect(transport).toHaveBeenCalledOnce();
  },
);

async function bootstrapTenant(t: Tenant): Promise<void> {
  const migration = await readFile(
    new URL(
      "../../../../../packages/database/prisma/migrations/20261204020000_bootstrap_text_recovery/migration.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const query = /^INSERT INTO text_recovery_work[\s\S]*?;/mu.exec(migration)?.[0];
  if (!query) throw new Error("Text recovery bootstrap statement not found");
  // Run the production inventory query restricted to this suite's isolated tenant.
  await t.db.$executeRawUnsafe(
    query.replace("\nGROUP BY", "\nWHERE e.workspace_id = $1::uuid\nGROUP BY"),
    t.context.workspaceId,
  );
}
