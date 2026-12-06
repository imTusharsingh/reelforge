import { existsSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ShotSpecSchema } from "@reelforge/contracts";
import { VideoRunEngine } from "../orchestration/video-run.engine.js";
import { RunsQueue } from "../runs/runs.queue.js";
import { runsFixture } from "../runs/runs.fixture.js";
import { submissionHold } from "../runs/run-outcomes.js";
import {
  seedPlayableShotReceipts,
  fixtureWordAligner,
  fixturePinnedAlignment,
} from "./media-recovery.fixture.js";

import {
  atShotPlanning,
  alignFixture,
  syncedLengths,
  type Setup,
} from "./early-narration.fixture.js";

const fixture = runsFixture();
const database = Boolean(process.env.DATABASE_URL);
const ffmpeg =
  existsSync(process.env.FFMPEG_PATH ?? "/usr/bin/ffmpeg") &&
  existsSync(process.env.FFPROBE_PATH ?? "/usr/bin/ffprobe");

beforeEach(() => {
  vi.stubEnv("GEMINI_TTS_MODEL", "fixture-tts");
  vi.stubEnv("GEMINI_MUSIC_MODEL", "fixture-music");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.skipIf(!database || !ffmpeg).each([
  [20, "NARRATION_TOO_SHORT"],
  [36, "NARRATION_TOO_LONG"],
] as const)(
  "rejects %is audio before paid clips without trimming the source",
  async (seconds, reason) => {
    const { t, run, job, native, bindings } = await atShotPlanning(fixture, seconds);
    bindings();
    const submit = vi.spyOn(native.tts, "submit");
    const fetch = vi.spyOn(native.tts, "fetch");
    const music = vi.spyOn(native.music, "submit");
    await expect(t.engine.process(job)).resolves.toBeNull();
    expect(await t.store.get(t.context, run.id)).toMatchObject({
      state: "FAILED",
      pauseReason: reason,
    });
    expect(fetch).toHaveBeenCalledWith(expect.any(String), undefined);
    expect(submit).toHaveBeenCalledOnce();
    expect(music).not.toHaveBeenCalled();
    expect(native.submitted).toHaveLength(0);
    expect(
      await t.db.usageReservation.findMany({ where: { workspaceId: run.workspaceId } }),
    ).toMatchObject([{ status: "COMMITTED", committedMinor: 1n }]);
    await t.engine.process(job);
    expect(submit).toHaveBeenCalledOnce();
  },
);

it.skipIf(!database || !ffmpeg).each([
  { voiced: 28, wordEnd: 28, accepted: true },
  { voiced: 31, wordEnd: 30.55, accepted: false },
  { voiced: 31, wordEnd: 28, accepted: false },
])(
  "checks a story's full track before clips ($voiced s audio, aligned to $wordEnd s)",
  async ({ voiced, wordEnd, accepted }) => {
    const { t, run, job, native, bindings } = await atShotPlanning(fixture, 31, "L2", 30, voiced);
    await t.db.videoRun.update({
      where: { id: run.id },
      data: {
        inputSnapshot: {
          ...(run.inputSnapshot as Record<string, string>),
          brief: { ...t.brief, formatKey: "story" },
        },
      },
    });
    bindings();
    const word = { text: "fixture", start: wordEnd - 0.3, end: wordEnd };
    const align = vi.spyOn(fixtureWordAligner, "alignMeasured").mockResolvedValueOnce({
      words: [word],
      highlights: [word],
    });
    const fetch = vi.spyOn(native.tts, "fetch");
    await t.engine.process(job);
    expect(align.mock.calls[0]?.[4]).toBeGreaterThan(30.9);
    expect(await t.store.get(t.context, run.id)).toMatchObject(
      accepted
        ? { state: "GENERATING", pauseReason: null }
        : { state: "FAILED", pauseReason: "NARRATION_TOO_LONG" },
    );
    expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.any(String), undefined);
    expect(native.submitted).toHaveLength(0);
    expect(
      await t.db.videoRunStep.count({ where: { runId: run.id, key: { startsWith: "shot-" } } }),
    ).toBe(accepted ? 4 : 0);
  },
);

it.skipIf(!database || !ffmpeg)(
  "waits for L1 approval and reuses one narrator asset at Assembly",
  async () => {
    const { t, run, job, native, bindings } = await atShotPlanning(fixture, 29, "L1");
    const media = bindings();
    const speak = vi.spyOn(native.tts, "submit");
    await t.engine.process(job);
    expect(speak).not.toHaveBeenCalled();
    expect(
      await t.db.videoRunStep.findFirst({ where: { runId: run.id, key: "SHOT_PLANNING" } }),
    ).toMatchObject({ state: "WAITING_APPROVAL" });
    await t.control.approve(t.context, run.id);
    await t.engine.process(job);
    expect(await t.store.get(t.context, run.id)).toMatchObject({ state: "GENERATING" });
    expect(speak).toHaveBeenCalledOnce();
    await seedPlayableShotReceipts(t, false);
    await t.engine.process(job);
    const render = vi
      .spyOn(media.renderer, "render")
      .mockRejectedValue(new Error("fixture render boundary"));
    await t.engine.process({ ...job, assembly: true });
    expect(render).toHaveBeenCalledOnce();
    expect(speak).toHaveBeenCalledOnce();
  },
);

it.skipIf(!database || !ffmpeg).each([40, 47.47])(
  "reuses the fitted %is narration for a 45s explainer after a worker restart",
  async (duration) => {
    const { t, run, job, native, bindings } = await atShotPlanning(fixture, duration, "L2", 45);
    const media = bindings();
    const plan = (await media.planning.saved(t.context, run, t.brief))!;
    const lengths = plan.manifest.shots.map((shot) => shot.durationSeconds);
    const words =
      duration > 45
        ? await alignFixture(media, t, run, lengths, 44)
        : await alignFixture(media, t, run);
    using _alignment = fixturePinnedAlignment(words);
    const preflight = vi.spyOn(media.renderer, "checkNarrationTiming");
    const speak = vi.spyOn(native.tts, "submit");
    await t.engine.process(job);
    expect(await t.store.get(t.context, run.id)).toMatchObject({ state: "GENERATING" });
    expect(speak).toHaveBeenCalledOnce();

    expect(preflight).toHaveBeenCalledOnce();
    const { objectKey, checksumSha256 } = preflight.mock.calls[0]![0].narration;
    const verified = await preflight.mock.results[0]!.value;
    expect(verified).toBeDefined();
    const stage = await t.db.videoRunStep.findFirstOrThrow({
      where: { runId: run.id, key: "SHOT_PLANNING", state: "SUCCEEDED" },
    });
    expect(stage.output).toMatchObject({ narrationFit: { ...verified, checksum: checksumSha256 } });

    const restarted = bindings();
    await alignFixture(restarted, t, run);
    await seedPlayableShotReceipts(t, false);
    await t.engine.process(job);
    const render = vi
      .spyOn(restarted.renderer, "render")
      .mockRejectedValue(new Error("fixture render boundary"));
    await t.engine.process({ ...job, assembly: true });
    expect(render).toHaveBeenCalledOnce();
    const input = render.mock.calls[0]![0];
    expect(input.narration).toMatchObject({ objectKey, checksumSha256 });
    const edit = input.clips.map((clip) => clip.seconds);
    if (duration > 45) {
      expect(edit).toEqual(lengths);
      if (!verified || !("pace" in verified))
        throw new Error("Expected a verified pace correction");
      expect(input.pace).toBe(verified.pace);
    } else {
      expect(edit.reduce((sum, length) => sum + length, 0)).toBe(42);
      expect(edit).toEqual(syncedLengths);
      expect(input.pace).toBe(1);
    }
    expect(speak).toHaveBeenCalledOnce();
    expect(
      await t.db.videoRunStep.count({ where: { runId: run.id, key: "media:narration" } }),
    ).toBe(1);
  },
);

it.skipIf(!database || !ffmpeg).each([
  [40, 100],
  [45, 300],
] as const)(
  "pauses a %is plan with a %i¢ cap before the first narration dispatch",
  async (target, approvedMaxMinor) => {
    const { t, run, job, native, bindings } = await atShotPlanning(fixture, 42, "L2", target);
    bindings();
    await t.db.videoRun.update({
      where: { id: run.id },
      data: {
        inputSnapshot: {
          ...(run.inputSnapshot as Record<string, string>),
          approvedMaxMinor,
        },
      },
    });
    const speak = vi.spyOn(native.tts, "submit");
    await t.engine.process(job);
    await t.engine.process(job);
    expect(await t.store.get(t.context, run.id)).toMatchObject({
      state: "SHOT_PLANNING",
      pauseReason: "BUDGET_CAP",
    });
    expect(speak).not.toHaveBeenCalled();
    expect(native.submitted).toHaveLength(0);
    expect(await t.db.usageReservation.count({ where: { workspaceId: run.workspaceId } })).toBe(0);
    expect(await t.db.budgetEnvelope.count({ where: { runId: run.id } })).toBe(0);
  },
);

it.skipIf(!database || !ffmpeg).each([true, false])(
  "recalculates a longer edit before paid clips and obeys its approved limit (affordable = %s)",
  async (affordable) => {
    const { t, run, job, native, bindings } = await atShotPlanning(fixture, 42, "L2", 40);
    const lengths = [6, 8, 7, 9, 6, 8];
    const words = await alignFixture(bindings(), t, run, lengths, 41.4);
    using _alignment = fixturePinnedAlignment(words);
    if (!affordable) {
      await t.db.videoRun.update({
        where: { id: run.id },
        data: {
          inputSnapshot: {
            ...(run.inputSnapshot as Record<string, string>),
            approvedMaxMinor: 350,
          },
        },
      });
    }
    const speak = vi.spyOn(native.tts, "submit");
    await t.engine.process(job);
    const steps = await t.db.videoRunStep.findMany({
      where: { runId: run.id, key: { startsWith: "shot-" } },
      orderBy: { key: "asc" },
    });
    expect(speak).toHaveBeenCalledOnce();
    if (!affordable) {
      expect(steps).toHaveLength(0);
      expect(await t.store.get(t.context, run.id)).toMatchObject({
        state: "SHOT_PLANNING",
        pauseReason: "BUDGET_CAP",
      });
      expect(await t.engine.process(job)).toBeNull();
      expect(speak).toHaveBeenCalledOnce();
      expect(native.submitted).toHaveLength(0);
      return;
    }
    expect(await t.store.get(t.context, run.id)).toMatchObject({ state: "GENERATING" });
    expect(steps.map((step) => ShotSpecSchema.parse(step.input).durationSeconds)).toEqual(lengths);
    expect(await t.db.budgetEnvelope.findFirstOrThrow({ where: { runId: run.id } })).toMatchObject({
      spentMinor: expect.any(Number),
      hardCapMinor: 800,
    });
  },
);

async function checkHeldRecovery(
  setup: Setup,
  terminal: "owner hold" | "cancellation",
  invalidFit = false,
): Promise<void> {
  const { t, run, job, native, bindings } = setup;
  const media = bindings();
  const speak = vi.spyOn(native.tts, "submit");
  const fetch = vi.spyOn(native.tts, "fetch");
  vi.spyOn(native.tts, "poll").mockResolvedValueOnce("running").mockResolvedValue("succeeded");
  vi.spyOn(t.runs, "attachJob").mockRejectedValueOnce(
    new Error("worker stopped before attachment"),
  );
  await expect(t.engine.process(job)).rejects.toThrow("worker stopped");
  const step = await t.db.videoRunStep.findFirstOrThrow({
    where: { runId: run.id, key: "media:narration" },
  });
  const id = await media.access.paid.jobReceipt(t.context, step);
  expect(id).toEqual(expect.any(String));
  expect(step.providerJobId).toBeNull();
  if (terminal === "cancellation") await t.control.cancel(t.context, run.id);
  else await expect(t.control.abandon(t.context, run.id, step.id)).rejects.toThrow("Reconcile");

  if (invalidFit) {
    const stage = await t.db.videoRunStep.findFirstOrThrow({
      where: { runId: run.id, key: "SHOT_PLANNING", state: "SUCCEEDED" },
    });
    await t.db.videoRunStep.update({
      where: { id: stage.id },
      data: { output: { narrationFit: { pace: "invalid" } } },
    });
  }

  const restarted = bindings();
  const engine = new VideoRunEngine(
    t.runs,
    restarted.access.boundary,
    t.generation,
    t.planning,
    t.artifacts,
  );
  const enqueue = vi.fn<RunsQueue["enqueue"]>().mockResolvedValue(undefined);
  t.runs.queue = Object.assign(Object.create(RunsQueue.prototype), { enqueue });
  for (const state of ["WAITING_EXTERNAL", "SUCCEEDED"]) {
    enqueue.mockClear();
    await engine.recover();
    expect(enqueue.mock.calls.map(([queued]) => queued)).toMatchObject([
      { runId: run.id, assembly: true, collectOnly: true },
    ]);
    await engine.process(enqueue.mock.calls[0]![0]);
    expect(await t.db.videoRunStep.findUnique({ where: { id: step.id } })).toMatchObject({
      providerJobId: id,
      state,
    });
  }
  enqueue.mockClear();
  await engine.recover();
  expect(enqueue).not.toHaveBeenCalled();
  expect(speak).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledExactlyOnceWith(id, undefined);
  expect(native.submitted).toHaveLength(0);
  expect(
    await t.db.usageReservation.findMany({ where: { workspaceId: run.workspaceId } }),
  ).toMatchObject([{ correlationId: step.id, status: "COMMITTED", committedMinor: 1n }]);
  expect(await t.store.get(t.context, run.id)).toMatchObject(
    terminal === "owner hold"
      ? { state: "SHOT_PLANNING", pauseReason: submissionHold(step.id) }
      : { state: "CANCELED", pauseReason: null },
  );
  if (terminal === "owner hold") {
    await expect(t.control.resume({ ...t.context, role: "EDITOR" }, run.id)).rejects.toThrow(
      "owner",
    );
    await t.control.resume(t.context, run.id);
    expect((await t.store.get(t.context, run.id)).pauseReason).toBeNull();
  }
}

it.skipIf(!database).each(["owner hold", "cancellation"] as const)(
  "collects the same narration from the actual recovery sweep after %s",
  async (terminal) => checkHeldRecovery(await atShotPlanning(fixture, 29), terminal),
);

it.skipIf(!database)("settles accepted narration even when the saved fit is invalid", async () => {
  await checkHeldRecovery(await atShotPlanning(fixture, 29), "cancellation", true);
});

it.skipIf(!database)(
  "cannot advance a canceled run after a late successful timing check",
  async () => {
    const { t, run, job, native, bindings } = await atShotPlanning(fixture, 29);
    const media = bindings();
    const measure = vi
      .spyOn(media.renderer, "checkNarrationTiming")
      .mockImplementationOnce(async () => {
        await t.control.cancel(t.context, run.id);
      });
    const speak = vi.spyOn(native.tts, "submit");
    await expect(t.engine.process(job)).resolves.toBeNull();
    expect(measure).toHaveBeenCalledOnce();
    expect(speak).toHaveBeenCalledOnce();
    expect(native.submitted).toHaveLength(0);
    expect(await t.store.get(t.context, run.id)).toMatchObject({ state: "CANCELED" });
    expect(
      await t.db.runEvent.count({
        where: {
          runId: run.id,
          type: "transition",
          payload: { path: ["to"], equals: "GENERATING" },
        },
      }),
    ).toBe(0);
  },
);

it.skipIf(!database || !ffmpeg)(
  "rejects speech still beyond the cut after correcting a small overrun",
  async () => {
    const { t, run, job, native, bindings } = await atShotPlanning(fixture, 30.1);
    bindings();
    const word = { text: "fixture", start: 29.7, end: 30.05 };
    const align = vi.spyOn(fixtureWordAligner, "alignMeasured").mockResolvedValue({
      words: [word],
      highlights: [word],
    });
    await t.engine.process(job);
    expect(align).toHaveBeenCalledTimes(2);
    expect(await t.store.get(t.context, run.id)).toMatchObject({
      state: "FAILED",
      pauseReason: "NARRATION_TOO_LONG",
    });
    expect(native.submitted).toHaveLength(0);
  },
);
