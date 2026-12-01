import { describe, expect, it } from "vitest";
import { saveAssemblyOutput } from "../modules/composition/assembly-archive.js";
import { runsFixture, type Tenant } from "../modules/runs/runs.fixture.js";
import type { Run } from "../modules/runs/runs.types.js";
import { claimAssemblyRender, settleAssemblyRender } from "./run-render-claim.js";

const checksumSha256 = "a".repeat(64);
const asset = { objectKey: `runs/permanent/${checksumSha256}`, checksumSha256 };
const inputs = {
  clips: [{ receipt: asset, seconds: 30, transition: "cut" }],
  narration: asset,
  music: asset,
  transcript: "Test render",
  language: "English",
  pace: 1,
};

async function preparing(t: Tenant): Promise<{ run: Run; stageId: string }> {
  const db = t.store.scoped(t.context);
  await db.videoRun.updateMany({ where: { id: t.run.id }, data: { state: "ASSEMBLING" } });
  const stage = await db.videoRunStep.create({
    data: {
      workspaceId: t.context.workspaceId,
      runId: t.run.id,
      key: "ASSEMBLING",
      input: { preserved: "fixture" },
      idempotencyKey: `${t.run.id}:ASSEMBLING:1`,
      state: "RUNNING",
    },
  });
  return { run: await t.store.get(t.context, t.run.id), stageId: stage.id };
}

describe.skipIf(!process.env.DATABASE_URL)("standalone render claim transaction", () => {
  const { tenant } = runsFixture();

  it("archives only the current result when stale and duplicate workers race", async () => {
    const t = await tenant();
    const { run, stageId } = await preparing(t);
    const first = await claimAssemblyRender(t.store, t.context, run, stageId, inputs);
    const head = await t.store.get(t.context, run.id);
    const replay = await claimAssemblyRender(t.store, t.context, head, stageId, inputs);
    expect(replay.scope).toEqual(first.scope);

    const updated = { ...inputs, transcript: "Edited render" };
    const latest = await t.store.get(t.context, run.id);
    const current = await claimAssemblyRender(t.store, t.context, latest, stageId, updated);
    expect(current.scope.attemptId).not.toBe(first.scope.attemptId);
    await expect(
      claimAssemblyRender(t.store, t.context, latest, stageId, inputs),
    ).rejects.toThrow();

    const artifact = await t.artifacts.put(t.context, "final", Buffer.from("fixture"), "video/mp4");
    const publish: Parameters<typeof settleAssemblyRender<void>>[3] = async (db, locked) => {
      await saveAssemblyOutput(db, locked, locked.revision, [artifact]);
    };
    const outcomes = await Promise.allSettled([
      settleAssemblyRender(t.store, t.context, first.scope, publish),
      settleAssemblyRender(t.store, t.context, current.scope, publish),
      settleAssemblyRender(t.store, t.context, current.scope, publish),
    ]);
    expect(outcomes[0]?.status).toBe("rejected");
    expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const db = t.store.scoped(t.context);
    const output = await db.videoRunStep.findMany({
      where: { runId: run.id, key: "local:assembly" },
    });
    expect(output).toHaveLength(1);
    expect(output[0]?.output).toMatchObject({ storageArtifacts: [artifact] });
    const stage = await db.videoRunStep.findFirstOrThrow({ where: { id: stageId } });
    expect(stage.input).toMatchObject({
      preserved: "fixture",
      standaloneRender: { consumed: true },
    });
  });

  it("rolls back both archive and claim consumption if settlement fails, and rejects a paused run", async () => {
    const t = await tenant();
    const { run, stageId } = await preparing(t);
    const { scope } = await claimAssemblyRender(t.store, t.context, run, stageId, inputs);
    await expect(
      settleAssemblyRender(t.store, t.context, scope, async (db, locked) => {
        await saveAssemblyOutput(db, locked, locked.revision, []);
        throw new Error("simulated interruption before commit");
      }),
    ).rejects.toThrow("simulated interruption");
    const db = t.store.scoped(t.context);
    expect(await db.videoRunStep.count({ where: { runId: run.id, key: "local:assembly" } })).toBe(
      0,
    );
    expect(await db.videoRunStep.findFirstOrThrow({ where: { id: stageId } })).toMatchObject({
      input: { standaloneRender: { consumed: false } },
    });
    await db.videoRun.updateMany({ where: { id: run.id }, data: { pauseReason: "fixture hold" } });
    await expect(
      settleAssemblyRender(t.store, t.context, scope, async () => {
        throw new Error("callback should not run");
      }),
    ).rejects.toThrow("Required assembly inputs are pending or failed");
  });
});
