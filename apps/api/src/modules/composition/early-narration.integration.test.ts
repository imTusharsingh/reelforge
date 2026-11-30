import { existsSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ShotSpecSchema } from "@reelforge/contracts";
import { VideoRunEngine } from "../orchestration/video-run.engine.js";
import type { Run, RunJob } from "../runs/runs.types.js";
import { RunsQueue } from "../runs/runs.queue.js";
import { runsFixture, type Tenant } from "../runs/runs.fixture.js";
import { submissionHold } from "../runs/run-outcomes.js";
import { scriptFixture } from "../script/planning.fixture.js";
import { bindMedia } from "./media-bindings.fixture.js";
import {
  fakeMediaPorts,
  seedPlayableShotReceipts,
  fixtureWordAligner,
} from "./media-recovery.fixture.js";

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

function wave(seconds: number): Buffer {
  const body = Buffer.alloc(44 + seconds * 16000 * 2);
  body.write("RIFF");
  body.writeUInt32LE(body.length - 8, 4);
  body.write("WAVEfmt ", 8);
  body.writeUInt32LE(16, 16);
  body.writeUInt16LE(1, 20);
  body.writeUInt16LE(1, 22);
  body.writeUInt32LE(16000, 24);
  body.writeUInt32LE(32000, 28);
  body.writeUInt16LE(2, 32);
  body.writeUInt16LE(16, 34);
  body.write("data", 36);
  body.writeUInt32LE(body.length - 44, 40);
  for (let i = 44; i < body.length; i += 2) body.writeInt16LE(i % 96 < 48 ? 800 : -800, i);
  return body;
}

type Setup = {
  t: Tenant;
  run: Run;
  job: RunJob;
  native: ReturnType<typeof fakeMediaPorts>;
  bindings: () => ReturnType<typeof bindMedia>;
};

async function atShotPlanning(seconds: number, autonomy: "L1" | "L2" = "L2"): Promise<Setup> {
  const narrator = {
    providerId: "gemini" as const,
    voiceId: "fixture",
    language: "English",
    pace: 1,
  };
  const t = await fixture.tenant(autonomy, 30, narrator);
  const run = t.run;
  const job = t.runs.job(t.context, run.id);
  if (autonomy === "L1") {
    await t.engine.process(job);
    await t.control.approve(t.context, run.id);
  }
  await t.engine.process(job);
  if (autonomy === "L1") {
    await t.engine.process(job);
    await t.control.approve(t.context, run.id);
  }
  await t.engine.process(job);
  expect((await t.store.get(t.context, run.id)).state).toBe("SHOT_PLANNING");
  const shots = await t.store.scoped(t.context).shotSpec.findMany({
    where: { runId: run.id },
    orderBy: { ordinal: "asc" },
  });
  const native = fakeMediaPorts(
    t.context.workspaceId,
    t.storage,
    {
      audio: wave(seconds),
      image: Buffer.from("image"),
      clip: Buffer.from("clip"),
    },
    [],
  );
  const bindings = (): ReturnType<typeof bindMedia> => {
    const media = bindMedia(t, native);
    vi.spyOn(media.planning, "saved").mockResolvedValue({
      script: scriptFixture(),
      manifest: {
        schemaVersion: "1.0",
        workspaceId: run.workspaceId,
        runId: run.id,
        briefId: t.brief.id,
        briefVersion: 1,
        narratorVoice: narrator,
        prompts: [],
        shots: shots.map(({ document }) => ShotSpecSchema.parse(document)),
      },
    });
    return media;
  };
  return { t, run, job, native, bindings };
}

it.skipIf(!database || !ffmpeg).each([
  [20, "NARRATION_TOO_SHORT"],
  [36, "NARRATION_TOO_LONG"],
] as const)(
  "rejects %is audio before paid clips without trimming the source",
  async (seconds, reason) => {
    const { t, run, job, native, bindings } = await atShotPlanning(seconds);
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

it.skipIf(!database || !ffmpeg)(
  "waits for L1 approval and reuses one narrator asset at Assembly",
  async () => {
    const { t, run, job, native, bindings } = await atShotPlanning(29, "L1");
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

async function checkHeldRecovery(
  setup: Setup,
  terminal: "owner hold" | "cancellation",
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
  async (terminal) => checkHeldRecovery(await atShotPlanning(29), terminal),
);

it.skipIf(!database)(
  "cannot advance a canceled run after a late successful timing check",
  async () => {
    const { t, run, job, native, bindings } = await atShotPlanning(29);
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
  "rejects spoken words in the small audio padding tolerance",
  async () => {
    const { t, run, job, native, bindings } = await atShotPlanning(30.1);
    bindings();
    const word = { text: "fixture", start: 29.7, end: 30.05 };
    const align = vi.spyOn(fixtureWordAligner, "alignMeasured").mockResolvedValueOnce({
      words: [word],
      highlights: [word],
    });
    await t.engine.process(job);
    expect(align).toHaveBeenCalledOnce();
    expect(await t.store.get(t.context, run.id)).toMatchObject({
      state: "FAILED",
      pauseReason: "NARRATION_TOO_LONG",
    });
    expect(native.submitted).toHaveLength(0);
  },
);
