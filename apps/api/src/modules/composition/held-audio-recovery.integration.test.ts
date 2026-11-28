import { afterEach, expect, it, vi } from "vitest";
import { runsFixture } from "../runs/runs.fixture.js";
import { RunsQueue } from "../runs/runs.queue.js";
import * as audio from "../runs/run-audio.js";
import type { Step } from "../runs/runs.types.js";
import { submissionHold } from "../runs/run-outcomes.js";
import { bindMedia } from "./media-bindings.fixture.js";
import { setupAssembly } from "./media-assembly.fixture.js";

const fixture = runsFixture();
afterEach(() => vi.unstubAllEnvs());

it.skipIf(!process.env.DATABASE_URL)(
  "keeps the owner hold through two sweeps that attach and settle ledger-only audio",
  async () => {
    const { t, run, native, bindings } = await setupAssembly(fixture);
    const music = vi.spyOn(native.music, "submit");
    const narration = vi.spyOn(native.tts, "submit");
    vi.spyOn(t.runs, "attachJob").mockRejectedValueOnce(
      new Error("worker stopped before attachment"),
    );
    await expect(
      bindings.jobs.tick(
        t.context,
        run,
        "music",
        native.music,
        { prompt: "instrumental" },
        8,
        "music",
        "v1",
        30,
      ),
    ).rejects.toThrow("worker stopped");
    const step = await t.db.videoRunStep.findFirstOrThrow({
      where: { runId: run.id, key: "media:music" },
    });
    expect(step.providerJobId).toBeNull();
    const { providerJobId } = await music.mock.results[0]!.value;
    expect(await bindings.access.paid.jobReceipt(t.context, step)).toBe(providerJobId);
    const pauseReason = submissionHold(step.id);
    await t.db.videoRun.update({ where: { id: run.id }, data: { pauseReason } });
    music.mockClear();
    vi.spyOn(native.music, "poll").mockResolvedValueOnce("running").mockResolvedValue("succeeded");
    bindMedia(t, native);
    const enqueue = vi.fn<RunsQueue["enqueue"]>().mockResolvedValue(undefined);
    t.runs.queue = Object.assign(Object.create(RunsQueue.prototype), { enqueue });
    for (const state of ["WAITING_EXTERNAL", "SUCCEEDED"]) {
      enqueue.mockClear();
      await t.engine.recover();
      expect(enqueue.mock.calls.map(([job]) => job)).toMatchObject([
        { runId: run.id, assembly: true, collectOnly: true },
      ]);
      await t.engine.process(enqueue.mock.calls[0]![0]);
      expect(await t.store.get(t.context, run.id)).toMatchObject({
        state: "ASSEMBLING",
        pauseReason,
      });
      expect(await t.db.videoRunStep.findUniqueOrThrow({ where: { id: step.id } })).toMatchObject({
        state,
        providerJobId,
      });
    }
    expect(music).not.toHaveBeenCalled();
    expect(narration).not.toHaveBeenCalled();
    expect(
      await t.db.usageReservation.findMany({ where: { workspaceId: run.workspaceId } }),
    ).toMatchObject([{ correlationId: step.id, status: "COMMITTED", committedMinor: 8n }]);
    expect(await t.db.budgetEnvelope.findFirstOrThrow({ where: { runId: run.id } })).toMatchObject({
      spentMinor: 8,
      reservedMinor: 0,
    });
    await expect(t.control.resume({ ...t.context, role: "EDITOR" }, run.id)).rejects.toThrow(
      "owner",
    );
    await t.control.resume(t.context, run.id);
    expect((await t.store.get(t.context, run.id)).pauseReason).toBeNull();
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "the original sender attaches during recovery without releasing the owner hold",
  async () => {
    const { t, run, native, bindings } = await setupAssembly(fixture);
    const music = vi.spyOn(native.music, "submit");
    const narration = vi.spyOn(native.tts, "submit");
    const fetch = vi.spyOn(native.music, "fetch");
    vi.spyOn(native.music, "poll")
      .mockResolvedValueOnce("running")
      .mockResolvedValueOnce("running")
      .mockResolvedValue("succeeded");
    const ledgerOnly = Promise.withResolvers<Step>();
    const allowAttach = Promise.withResolvers<void>();
    const attach = t.runs.attachJob.bind(t.runs);
    vi.spyOn(t.runs, "attachJob").mockImplementationOnce(async (context, step, id) => {
      ledgerOnly.resolve(step);
      await allowAttach.promise;
      return attach(context, step, id);
    });
    const worker = bindings.jobs.tick(
      t.context,
      run,
      "music",
      native.music,
      { prompt: "instrumental" },
      8,
      "music",
      "v1",
      30,
    );
    try {
      const step = await Promise.race([
        ledgerOnly.promise,
        worker.then((): never => {
          throw new Error("Missing audio admission");
        }),
      ]);
      await expect(t.control.abandon(t.context, run.id, step.id)).rejects.toThrow(
        "Reconcile the provider submission",
      );
      const reason = submissionHold(step.id);
      const marker = { runId: run.id, key: "control:audio-owner-resume" };
      expect(await t.db.videoRunStep.findFirstOrThrow({ where: marker })).toMatchObject({
        state: "WAITING_APPROVAL",
        input: { reason },
      });
      expect(await t.store.get(t.context, run.id)).toMatchObject({ pauseReason: reason });
      bindMedia(t, native);
      const enqueue = vi.fn<RunsQueue["enqueue"]>().mockResolvedValue(undefined);
      t.runs.queue = Object.assign(Object.create(RunsQueue.prototype), { enqueue });
      const readAudio = audio.acceptedAudio;
      const read = vi.spyOn(audio, "acceptedAudio").mockImplementationOnce(async (...args) => {
        const accepted = await readAudio(...args);
        expect(accepted).toMatchObject([{ id: step.id, providerJobId: null }]);
        // Finish the original attachment after the sweep's ledger read and before it queues collection.
        allowAttach.resolve();
        await worker;
        return accepted;
      });
      try {
        for (const state of ["WAITING_EXTERNAL", "SUCCEEDED"]) {
          enqueue.mockClear();
          await t.engine.recover();
          expect(enqueue.mock.calls.map(([job]) => job)).toMatchObject([
            { assembly: true, collectOnly: true, runId: run.id },
          ]);
          await t.engine.process(enqueue.mock.calls[0]![0]);
          expect(await t.store.get(t.context, run.id)).toMatchObject({
            pauseReason: reason,
            state: "ASSEMBLING",
          });
          expect(
            await t.db.videoRunStep.findUniqueOrThrow({ where: { id: step.id } }),
          ).toMatchObject({ state });
        }
      } finally {
        read.mockRestore();
      }
      expect(music).toHaveBeenCalledOnce();
      expect(narration).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledOnce();
      expect(
        await t.db.usageReservation.findMany({ where: { workspaceId: run.workspaceId } }),
      ).toMatchObject([{ correlationId: step.id, status: "COMMITTED", committedMinor: 8n }]);
      expect(
        await t.db.budgetEnvelope.findFirstOrThrow({ where: { runId: run.id } }),
      ).toMatchObject({ reservedMinor: 0, spentMinor: 8 });
      await expect(t.control.resume({ ...t.context, role: "EDITOR" }, run.id)).rejects.toThrow(
        "owner",
      );
      expect(await t.db.videoRunStep.findFirstOrThrow({ where: marker })).toMatchObject({
        state: "WAITING_APPROVAL",
      });
      enqueue.mockClear();
      await t.control.resume(t.context, run.id);
      expect(await t.db.videoRunStep.findFirstOrThrow({ where: marker })).toMatchObject({
        state: "SUCCEEDED",
      });
      expect((await t.store.get(t.context, run.id)).pauseReason).toBeNull();
      expect(enqueue.mock.calls.map(([job]) => [job.assembly, job.collectOnly])).toEqual([
        [true, undefined],
      ]);
    } finally {
      allowAttach.resolve();
      await worker;
    }
  },
);
