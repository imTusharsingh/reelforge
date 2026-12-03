import { afterEach, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { json } from "../runs/runs.types.js";
import { runsFixture } from "../runs/runs.fixture.js";
import { PLANNING_MANIFEST_KEY } from "../runs/run-outcomes.js";
import { LocalAssemblyFailure } from "./local-assembly-failure.js";
import { atShotPlanning, alignFixture } from "./early-narration.fixture.js";
import { fixturePinnedAlignment } from "./media-recovery.fixture.js";

const fixture = runsFixture();
const database = Boolean(process.env.DATABASE_URL);
const ffmpeg =
  existsSync(process.env.FFMPEG_PATH ?? "/usr/bin/ffmpeg") &&
  existsSync(process.env.FFPROBE_PATH ?? "/usr/bin/ffprobe");
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.skipIf(!database || !ffmpeg).each([false, true])(
  "rechecks saved paid narration only when no shot has been started (prior work = %s)",
  async (started) => {
    const { t, run, job, native, bindings } = await atShotPlanning(fixture, 40, "L2", 45);
    const media = bindings();
    const words = await alignFixture(media, t, run);
    using _alignment = fixturePinnedAlignment(words);
    const save = (await media.planning.saved(t.context, run, t.brief))!;
    await t.db.videoRunStep.create({
      data: {
        runId: run.id,
        workspaceId: run.workspaceId,
        key: PLANNING_MANIFEST_KEY,
        idempotencyKey: `${run.id}:fixture-plan`,
        input: {},
        output: json(save),
        state: "SUCCEEDED",
      },
    });
    // Simulate the previous build: estimate first, then reject the already-paid short audio.
    await t.planning.prepare(t.context, await t.store.get(t.context, run.id));
    vi.spyOn(media.renderer, "checkNarrationTiming").mockRejectedValueOnce(
      new LocalAssemblyFailure("NARRATION_TOO_SHORT", "39.4 seconds in a 45-second plan"),
    );
    const speak = vi.spyOn(native.tts, "submit");
    await t.engine.process(job);
    expect(await t.store.get(t.context, run.id)).toMatchObject({
      state: "FAILED",
      pauseReason: "NARRATION_TOO_SHORT",
    });
    const shots = { runId: run.id, key: { startsWith: "shot-" } };
    const original = await t.db.videoRunStep.findMany({ where: shots, orderBy: { key: "asc" } });
    expect(speak).toHaveBeenCalledOnce();
    await expect(t.control.resume(t.context, run.id)).rejects.toThrow("Run cannot resume");
    await expect(t.control.resume({ ...t.context, role: "EDITOR" }, run.id, true)).rejects.toThrow(
      "owner",
    );
    if (started) {
      await t.db.videoRunStep.update({
        where: { id: original[0]!.id },
        data: { startedAt: new Date() },
      });
      await expect(t.control.resume(t.context, run.id, true)).rejects.toThrow("safely reuse");
      expect(await t.store.get(t.context, run.id)).toMatchObject({ state: "FAILED" });
      return;
    }
    await t.control.resume(t.context, run.id, true);
    const queuedRevision = (await t.store.get(t.context, run.id)).revision;
    await t.control.resume(t.context, run.id, true);
    expect((await t.store.get(t.context, run.id)).revision).toBe(queuedRevision);
    expect(await t.store.get(t.context, run.id)).toMatchObject({
      state: "SHOT_PLANNING",
      pauseReason: null,
    });
    await t.engine.process(job);
    const after = await t.db.videoRunStep.findMany({ where: shots, orderBy: { key: "asc" } });
    expect(after.map((step) => step.id)).toEqual(original.map((step) => step.id));
    expect(await t.store.get(t.context, run.id)).toMatchObject({ state: "GENERATING" });
    expect(speak).toHaveBeenCalledOnce();
    expect(native.submitted).toHaveLength(0);
  },
);
