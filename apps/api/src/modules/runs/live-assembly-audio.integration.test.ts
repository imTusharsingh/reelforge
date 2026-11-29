import { expect, it, vi } from "vitest";
import { GeminiTts, Interactions, ProviderHttp } from "@reelforge/ai-providers";
import { ProviderArtifacts } from "../openai/provider-artifacts.js";
import { bindMedia } from "../composition/media-bindings.fixture.js";
import { fakeMediaPorts } from "../composition/media-recovery.fixture.js";
import { reaskTextAttempt } from "../usage-budget/text-attempt-owner.js";
import { submissionHold } from "./run-outcomes.js";
import { runsFixture } from "./runs.fixture.js";

const fixture = runsFixture();
const test = it.skipIf(!process.env.DATABASE_URL);

it.skipIf(!process.env.DATABASE_URL || !process.env.FFMPEG_PATH || !process.env.FFPROBE_PATH)(
  "collects the admitted narration once, normalizing PCM or holding invalid audio with its size",
  async () => {
    for (const [data, byteSize] of [
      [Buffer.alloc(48000, Buffer.from([0x34, 0x12])).toString("base64"), 48000],
      ["", 0],
      ["invalid-base64!", null],
    ] as const) {
      const t = await fixture.tenant();
      const run = await t.db.videoRun.update({
        where: { id: t.run.id },
        data: { state: "ASSEMBLING" },
      });
      const native = fakeMediaPorts(
        run.workspaceId,
        t.storage,
        { clip: Buffer.alloc(0), image: Buffer.alloc(0), audio: Buffer.alloc(0) },
        [],
      );
      const { jobs, accounts, access } = bindMedia(t, native);
      const key = "media:narration",
        model = "gemini-3.8-flash-tts";
      const spec = { text: "Fixture", voice: "Kore" };
      const step = await accounts.begin(t.context, run, key, spec, 1, model);
      await accounts.prepare(t.context, run, step, model);
      const jobId = "existing-job";
      await access.paid.dispatch(t.context, step, async () => jobId);
      await t.db.providerRequest.updateMany({
        where: { correlationId: step.id },
        data: { responseMetadata: { dispatched: true, costKnown: false, providerJobId: jobId } },
      });
      await t.runs.attachJob(t.context, step, jobId);
      const mimeType = "audio/L16;rate=24000;channels=1";
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json({
          status: "completed",
          steps: [
            {
              type: "model_output",
              content: [{ type: "audio", mime_type: mimeType, data }],
            },
          ],
        }),
      );
      const port = new GeminiTts(
        new Interactions(
          new ProviderHttp("AIza" + "aB1".repeat(12), "gemini", fetcher),
          new ProviderArtifacts(t.storage, run.workspaceId),
        ),
        model,
      );
      const submit = vi.spyOn(port, "submit");
      const collect = (): ReturnType<typeof jobs.tick> =>
        jobs.tick(t.context, run, "narration", port, spec, 1, model, "channel-narrator:v1", 1);
      if (byteSize) {
        expect((await collect())?.receipt).toMatchObject({
          providerJobId: jobId,
          mimeType: "audio/mpeg",
        });
        await collect();
      } else {
        await expect(collect()).rejects.toThrow("PROVIDER_INVALID_AUDIO");
        expect(await t.store.get(t.context, run.id)).toMatchObject({
          state: "ASSEMBLING",
          pauseReason: "PROVIDER_INVALID_AUDIO",
        });
        expect(await t.db.videoRunStep.findUniqueOrThrow({ where: { id: step.id } })).toMatchObject(
          {
            state: "FAILED",
            error: { code: "PROVIDER_INVALID_AUDIO", media: { mimeType, byteSize } },
          },
        );
        await expect(t.engine.process(t.runs.job(t.context, run.id))).resolves.toBeNull();
        expect(await t.db.notificationEvent.count({ where: { subjectId: run.id } })).toBe(1);
      }
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(submit).not.toHaveBeenCalled();
      expect(
        await t.db.providerRequest.findMany({ where: { correlationId: step.id } }),
      ).toMatchObject([
        {
          status: byteSize ? "SUCCEEDED" : "FAILED",
          errorCode: byteSize ? null : "PROVIDER_INVALID_OUTPUT",
          responseMetadata: {
            providerJobId: jobId,
            ...(!byteSize && { media: { mimeType, byteSize }, costKnown: false }),
          },
        },
      ]);
      expect(
        await t.db.usageReservation.findMany({ where: { workspaceId: run.workspaceId } }),
      ).toMatchObject([{ correlationId: step.id, status: "COMMITTED", committedMinor: 1n }]);
    }
  },
);

test("sibling attachment leaves dispatch invisible, then a lost response records one durable hold notification", async () => {
  const t = await fixture.tenant();
  const run = await t.db.videoRun.update({
    where: { id: t.run.id },
    data: { state: "GENERATING" },
  });
  const native = fakeMediaPorts(
    run.workspaceId,
    t.storage,
    { clip: Buffer.alloc(0), image: Buffer.alloc(0), audio: Buffer.alloc(0) },
    [],
  );
  const { accounts, access } = bindMedia(t, native);
  const first = await accounts.begin(t.context, run, "media:keyframe:0:v1", {}, 4, "fixture");
  const second = await accounts.begin(t.context, run, "media:keyframe:1:v1", {}, 4, "fixture");
  await accounts.prepare(t.context, run, first, "fixture");
  await accounts.prepare(t.context, run, second, "fixture");
  await access.paid.dispatch(t.context, first, async () => "attached-job");
  await access.paid.recordJob(t.context, first, "attached-job");
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<never>();
  const pending = access.paid.dispatch(t.context, second, () => {
    started.resolve();
    return response.promise;
  });
  const outcome = expect(pending).rejects.toThrow("RECONCILE_REQUIRED");
  try {
    await Promise.race([started.promise, pending]);
    await accounts.begin(t.context, run, "media:text:director", {}, 17, "fixture", true);
    await t.runs.attachJob(t.context, first, "attached-job");
    expect((await t.store.get(t.context, run.id)).pauseReason).toBeNull();
    const submitted = await t.db.runEvent.findFirstOrThrow({
      where: { stepId: first.id, type: "provider_submitted" },
    });
    expect(submitted.payload).not.toHaveProperty("reason");
    expect(submitted.payload).not.toHaveProperty("pauseReason");
    expect(await t.db.notificationEvent.count({ where: { subjectId: run.id } })).toBe(0);
  } finally {
    response.reject(new Error("lost response"));
    await outcome;
  }
  const reason = (await t.store.get(t.context, run.id)).pauseReason;
  expect(reason).toContain(second.id);
  expect(await t.db.notificationEvent.findMany({ where: { subjectId: run.id } })).toMatchObject([
    { eventType: "VIDEO_RUN_APPROVAL_REQUESTED", payload: { held: true, pauseReason: reason } },
  ]);
});

test("an owner re-ask exposes the other retired text sender and notifies once per held attempt", async () => {
  const t = await fixture.tenant();
  const run = await t.db.videoRun.update({ where: { id: t.run.id }, data: { state: "SCRIPTING" } });
  const native = fakeMediaPorts(
    run.workspaceId,
    t.storage,
    {
      clip: Buffer.alloc(0),
      image: Buffer.alloc(0),
      audio: Buffer.alloc(0),
    },
    [],
  );
  const { accounts } = bindMedia(t, native);
  const start = (key: string): ReturnType<typeof accounts.begin> =>
    accounts.begin(t.context, run, key, {}, 17, "fixture", true);
  const director = await start("media:text:director");
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const pending = accounts.dispatchTextAttempt(t.context, director, async (sent) => {
    await sent();
    started.resolve();
    await finish.promise;
    throw new Error("director timeout");
  });
  const notices = (): Promise<unknown[]> =>
    t.db.notificationEvent.findMany({
      where: { subjectId: run.id },
      orderBy: { occurredAt: "asc" },
    });
  await Promise.race([started.promise, pending]);
  const writer = await start("media:text:scriptwriter");
  try {
    await expect(
      accounts.dispatchTextAttempt(t.context, writer, async (sent) => {
        await sent();
        throw new Error("writer timeout");
      }),
    ).rejects.toThrow("writer timeout");
  } finally {
    finish.resolve();
    await expect(pending).rejects.toThrow("director timeout");
  }
  const writerReason = submissionHold(writer.id);
  expect((await t.store.get(t.context, run.id)).pauseReason).toBe(writerReason);
  expect(await notices()).toMatchObject([{ payload: { pauseReason: writerReason } }]);
  await reaskTextAttempt(t.runs, t.context, run.id, writer.id);
  const directorReason = submissionHold(director.id);
  expect((await t.store.get(t.context, run.id)).pauseReason).toBe(directorReason);
  expect(await notices()).toMatchObject([
    { payload: { pauseReason: writerReason } },
    { payload: { pauseReason: directorReason } },
  ]);
  expect(
    await t.db.usageReservation.count({
      where: { workspaceId: run.workspaceId, status: "RESERVED" },
    }),
  ).toBe(2);
});
