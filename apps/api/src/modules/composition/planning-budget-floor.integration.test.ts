import { RunsEvents } from "../runs/runs.events.js";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runsFixture, type Tenant } from "../runs/runs.fixture.js";
import type { Context, Step } from "../runs/runs.types.js";
import type { PaidTextInvocation, PaidTextResult } from "../usage-budget/text-attempt-runtime.js";
import { RunsQueue } from "../runs/runs.queue.js";
import { defaultProviderModels, type TextSpec, type TextCompletion } from "@reelforge/ai-providers";
import { imageCallCents } from "../scene-media/media-prices.js";
import { reaskTextAttempt } from "../usage-budget/text-attempt-owner.js";
import { ingestMatchedTextReceipt } from "../usage-budget/text-attempt-receipt-recovery.js";
import { planningFixture, scriptFixture, shotsFixture } from "../script/planning.fixture.js";
import { bindMedia } from "./media-bindings.fixture.js";
import { fakeMediaPorts, fixtureNarrator } from "./media-recovery.fixture.js";

const image = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/xsAAwMCAO+/p1sAAAAASUVORK5CYII=",
  "base64",
);

async function setup(
  fixture: ReturnType<typeof runsFixture>,
  approvedMaxMinor: number,
  hasCharacter = false,
): Promise<{
  t: Tenant;
  native: ReturnType<typeof fakeMediaPorts>;
  media: ReturnType<typeof bindMedia>;
}> {
  const t = await fixture.tenant("L2", 45, fixtureNarrator, false);
  await t.db.videoRun.update({
    where: { id: t.run.id },
    data: { inputSnapshot: { ...(t.run.inputSnapshot as object), approvedMaxMinor } },
  });
  const native = plannerPorts(t, hasCharacter);
  return { t, native, media: bindMedia(t, native) };
}

function plannerPorts(t: Tenant, hasCharacter = false): ReturnType<typeof fakeMediaPorts> {
  const shots = shotsFixture({ ...planningFixture(), runId: t.run.id, brief: t.brief }).map(
    (shot, ordinal) => ({
      ...shot,
      workspaceId: t.run.workspaceId,
      durationSeconds: ordinal % 2 ? 8 : 7,
    }),
  );
  return fakeMediaPorts(
    t.context.workspaceId,
    t.storage,
    { image, audio: Buffer.alloc(0), clip: Buffer.alloc(0) },
    [
      scriptFixture(),
      shots,
      {
        character: hasCharacter
          ? { front: "Front of leaf", side: "Side of leaf", fullBody: "Full leaf" }
          : null,
        styleFrame: "Leaves",
        keyframePrompts: shots.map(() => "Leaf"),
      },
    ],
  );
}

async function correctWriterCharge(t: Tenant): Promise<void> {
  const writer = await t.db.videoRunStep.findFirstOrThrow({
    where: { runId: t.run.id, key: "media:text:scriptwriter", state: "SUCCEEDED" },
  });
  const arm = await t.db.textAttemptEvidence.findFirstOrThrow({
    where: { attemptId: writer.id, kind: "ARMED" },
  });
  const where = { correlationId: writer.id };
  expect(await t.db.usageReservation.findFirst({ where })).toMatchObject({ committedMinor: 17n });
  await ingestMatchedTextReceipt(t.db, {
    target: {
      workspaceId: t.context.workspaceId,
      attemptId: writer.id,
      dispatchKey: writer.idempotencyKey,
      armNonce: arm.nonce,
      incarnation: (arm.data as { incarnation: string }).incarnation,
    },
    source: "google-project-audit",
    actor: "billing-fixture",
    reference: "corrected-writer-charge",
    observedAt: new Date().toISOString(),
    googleId: writer.providerJobId,
    actualMinor: 18,
    currency: "USD",
  });
  expect(await t.db.usageReservation.findFirst({ where })).toMatchObject({ committedMinor: 18n });
}

describe.skipIf(!process.env.DATABASE_URL)("first-run art spend and narration budget floor", () => {
  const fixture = runsFixture();
  afterEach(() => vi.unstubAllEnvs());

  // Six shortest supported (35s total) requests cost 307¢ with their receipt buffers.
  // Writer, director and art are 51¢, keyframes 24¢, music 8¢, critic 17¢.
  // The voice call is for the original 45s (2¢), not the possible 35s cut (1¢).
  // A fresh channel also needs one style image (4¢), so its floor is 413¢.
  it.each([
    { approvedMaxMinor: 300, admitsArt: false },
    { approvedMaxMinor: 409, admitsArt: false },
    { approvedMaxMinor: 412, admitsArt: false },
    { approvedMaxMinor: 413, admitsArt: true },
  ])(
    "checks a $approvedMaxMinor¢ cap between the director and art",
    async ({ approvedMaxMinor, admitsArt }) => {
      const { t, native } = await setup(fixture, approvedMaxMinor);
      const text = vi.spyOn(native.text, "complete");
      const reference = vi.spyOn(native.image, "submit");
      const speak = vi.spyOn(native.tts, "submit");
      vi.spyOn(native.tts, "poll").mockResolvedValue("running");
      const job = t.runs.job(t.context, t.run.id);
      await t.engine.process(job);
      await t.engine.process(job);
      expect(await t.store.get(t.context, t.run.id)).toMatchObject(
        admitsArt
          ? { state: "SHOT_PLANNING", pauseReason: null }
          : { state: "SCRIPTING", pauseReason: "BUDGET_CAP" },
      );
      const director = await t.db.videoRunStep.findFirstOrThrow({
        where: { runId: t.run.id, key: "media:text:director" },
      });
      expect(director).toMatchObject({ state: "SUCCEEDED", costMinor: 17 });
      expect(
        await t.db.usageReservation.findMany({ where: { correlationId: director.id } }),
      ).toMatchObject([{ status: "COMMITTED", committedMinor: 17n }]);
      if (admitsArt) {
        expect(reference).toHaveBeenCalledOnce();
        expect(text).toHaveBeenCalledTimes(3);
        expect(
          await t.db.runEvent.findFirst({
            where: { runId: t.run.id, type: "narration_budget_checked" },
            orderBy: { sequence: "asc" },
          }),
        ).toMatchObject({ payload: { minimumMinor: 413, hardCapMinor: 413 } });
      } else {
        expect(text).toHaveBeenCalledTimes(2);
        expect(reference).not.toHaveBeenCalled();
        expect(
          await t.db.videoRunStep.count({
            where: { runId: t.run.id, key: "media:text:art-director" },
          }),
        ).toBe(0);
        expect(
          await t.db.runEvent.count({ where: { runId: t.run.id, type: "budget_paused" } }),
        ).toBe(1);
      }
      // Drive the real next wake, not only the return from the art gate.
      await t.engine.process(job);
      expect(await t.store.get(t.context, t.run.id)).toMatchObject(
        admitsArt
          ? { state: "SHOT_PLANNING", pauseReason: null }
          : { state: "SCRIPTING", pauseReason: "BUDGET_CAP" },
      );
      expect(speak).toHaveBeenCalledTimes(Number(admitsArt));
      expect(native.submitted).toHaveLength(0);
    },
  );
  it.each(["art preparation", "reference dispatch"] as const)(
    "refuses the purchase after a 413¢ floor passes and the bill changes before %s",
    async (point) => {
      const { t, media, native } = await setup(fixture, 413);
      t.runs.events = new RunsEvents(t.store);
      const publish = vi.spyOn(t.runs.events, "publish");
      const text = vi.spyOn(native.text, "completePaid");
      const references = vi.spyOn(native.image, "submit");
      if (point === "art preparation") {
        const begin = media.accounts.begin.bind(media.accounts);
        vi.spyOn(media.accounts, "begin").mockImplementation(async (...args) => {
          if (args[2] === "media:text:art-director") await correctWriterCharge(t);
          return begin(...args);
        });
      } else {
        const reserve = media.accounts.reserve.bind(media.accounts);
        vi.spyOn(media.accounts, "reserve").mockImplementation(async (...args) => {
          await reserve(...args);
          if (args[2].key.startsWith("media:reference:")) await correctWriterCharge(t);
        });
      }
      const job = t.runs.job(t.context, t.run.id);
      await t.engine.process(job);
      await t.engine.process(job);
      const where = { runId: t.run.id, type: "narration_budget_checked" };
      expect(await t.db.runEvent.findFirst({ where })).toMatchObject({
        payload: { minimumMinor: 413 },
      });
      expect(await t.store.get(t.context, t.run.id)).toMatchObject({ pauseReason: "BUDGET_CAP" });
      expect(
        text.mock.calls.filter(([, key]) => key.includes("media:text:art-director")),
      ).toHaveLength(point === "art preparation" ? 0 : 1);
      expect(references).not.toHaveBeenCalled();
      const hold = await t.db.runEvent.findFirstOrThrow({
        where: { runId: t.run.id, type: "budget_paused" },
      });
      expect(publish.mock.calls.filter(([event]) => event.type === "budget_paused")).toEqual([
        [hold],
      ]);
      if (point === "art preparation")
        expect(
          await t.db.videoRunStep.count({
            where: { runId: t.run.id, key: "media:text:art-director" },
          }),
        ).toBe(0);
    },
  );

  it("prices all character views plus style before the first reference submission", async () => {
    const { t, native } = await setup(fixture, 413, true);
    const text = vi.spyOn(native.text, "complete");
    const reference = vi.spyOn(native.image, "submit");
    const job = t.runs.job(t.context, t.run.id);
    for (let tick = 0; tick < 3; tick++) await t.engine.process(job);
    expect(text).toHaveBeenCalledTimes(3);
    expect(reference).not.toHaveBeenCalled();
    expect(await t.store.get(t.context, t.run.id)).toMatchObject({
      state: "SCRIPTING",
      pauseReason: "BUDGET_CAP",
    });
    expect(
      await t.db.videoRunStep.count({
        where: { runId: t.run.id, key: { startsWith: "media:reference:" } },
      }),
    ).toBe(0);
  });

  it("admits narration at 409¢ when the channel can reuse the saved style", async () => {
    const { t } = await setup(fixture, 413);
    const seed = t.runs.job(t.context, t.run.id);
    await t.engine.process(seed);
    await t.engine.process(seed);
    const first = await t.store.get(t.context, t.run.id);
    expect(first.state).toBe("SHOT_PLANNING");
    const run = await t.runs.create(t.context, t.brief.id, randomUUID(), 409);
    const native = plannerPorts({ ...t, run }, true);
    bindMedia(t, native);
    const text = vi.spyOn(native.text, "complete");
    const reference = vi.spyOn(native.image, "submit");
    const speak = vi.spyOn(native.tts, "submit");
    vi.spyOn(native.tts, "poll").mockResolvedValue("running");
    const job = t.runs.job(t.context, run.id);
    for (let tick = 0; tick < 3; tick++) await t.engine.process(job);
    expect(text).toHaveBeenCalledTimes(3);
    expect(reference).not.toHaveBeenCalled();
    expect(speak).toHaveBeenCalledOnce();
    expect(await t.store.get(t.context, run.id)).toMatchObject({
      state: "SHOT_PLANNING",
      pauseReason: null,
    });
    expect(
      await t.db.runEvent.findFirst({
        where: { runId: run.id, type: "narration_budget_checked" },
        orderBy: { sequence: "asc" },
      }),
    ).toMatchObject({ payload: { minimumMinor: 409, hardCapMinor: 409 } });
  });

  it.each([413, 430])(
    "requires room for the held art call and its owner re-ask at %i¢",
    async (cap) => {
      const { t, native } = await setup(fixture, cap);
      const complete = native.text.completePaid!;
      const artDispatches: string[] = [];
      native.text.completePaid = async <T>(
        spec: TextSpec<T>,
        key: string,
        sent?: () => Promise<void>,
      ): Promise<TextCompletion<T>> => {
        if (key.includes("media:text:art-director")) {
          artDispatches.push(key);
          if (artDispatches.length === 1) {
            await sent?.();
            throw new Error("art transport lost after send");
          }
        }
        return complete(spec, key, sent);
      };
      const reference = vi.spyOn(native.image, "submit");
      const job = t.runs.job(t.context, t.run.id);
      await t.engine.process(job);
      await expect(t.engine.process(job)).rejects.toThrow("art transport lost");
      await t.engine.process(job);
      const where = { runId: t.run.id, key: "media:text:art-director" };
      const original = await t.db.videoRunStep.findFirstOrThrow({ where });
      await reaskTextAttempt(t.runs, t.context, t.run.id, original.id);
      const replacement = await t.db.videoRunStep.findFirstOrThrow({
        where: { ...where, attempt: 2 },
      });
      expect(replacement).toMatchObject({ state: "PENDING", output: { reaskOf: original.id } });
      await t.engine.process(job);

      expect(
        await t.db.usageReservation.findFirst({ where: { correlationId: original.id } }),
      ).toMatchObject({ status: "RESERVED", amountMinor: 17n });
      if (cap === 413) {
        expect(artDispatches).toEqual([original.idempotencyKey]);
        expect(reference).not.toHaveBeenCalled();
        expect(
          await t.db.usageReservation.count({
            where: { correlationId: replacement.id },
          }),
        ).toBe(0);
        expect(await t.db.videoRunStep.findUnique({ where: { id: replacement.id } })).toEqual(
          replacement,
        );
        expect(await t.store.get(t.context, t.run.id)).toMatchObject({
          state: "SCRIPTING",
          pauseReason: "BUDGET_CAP",
        });
      } else {
        expect(artDispatches).toEqual([original.idempotencyKey, replacement.idempotencyKey]);
        expect(reference).toHaveBeenCalledOnce();
        expect(await t.store.get(t.context, t.run.id)).toMatchObject({ state: "SHOT_PLANNING" });
      }
    },
  );

  it.each([413, 414])(
    "prices a proved undispatched art retry after a corrected writer bill at %i¢",
    async (cap) => {
      const { t, native, media } = await setup(fixture, cap);
      const dispatch = media.accounts.dispatchTextAttempt.bind(media.accounts);
      media.accounts.dispatchTextAttempt = async <T>(
        context: Context,
        step: Step,
        invoke: PaidTextInvocation<T>,
      ): Promise<PaidTextResult<T>> => {
        // A crashed worker committed PREPARED but did not reach the arm or transport.
        if (step.key === "media:text:art-director" && step.attempt === 1)
          throw new Error("art worker exited before arm");
        return dispatch(context, step, invoke);
      };
      const text = vi.spyOn(native.text, "completePaid");
      const reference = vi.spyOn(native.image, "submit");
      const job = t.runs.job(t.context, t.run.id);
      await t.engine.process(job);
      await expect(t.engine.process(job)).rejects.toThrow("art worker exited before arm");
      await correctWriterCharge(t);
      await t.engine.recover();
      const where = { runId: t.run.id, key: "media:text:art-director" };
      const first = await t.db.videoRunStep.findFirstOrThrow({ where });
      expect(first).toMatchObject({
        state: "CANCELLED",
        costMinor: 0,
        output: { closedBy: "NOT_DISPATCHED" },
      });
      expect(await t.db.usageReservation.count({ where: { correlationId: first.id } })).toBe(0);
      await t.engine.process(job);
      const artDispatches = text.mock.calls
        .map(([, key]) => key)
        .filter((key) => key.includes("media:text:art-director"));
      if (cap === 413) {
        expect(artDispatches).toEqual([]);
        expect(reference).not.toHaveBeenCalled();
        expect(await t.db.videoRunStep.count({ where })).toBe(1);
        expect(await t.store.get(t.context, t.run.id)).toMatchObject({
          state: "SCRIPTING",
          pauseReason: "BUDGET_CAP",
        });
      } else {
        const second = await t.db.videoRunStep.findFirstOrThrow({
          where: { ...where, attempt: 2 },
        });
        expect(second.state).toBe("SUCCEEDED");
        expect(artDispatches).toEqual([second.idempotencyKey]);
        expect(reference).toHaveBeenCalledOnce();
        expect(await t.store.get(t.context, t.run.id)).toMatchObject({
          state: "SHOT_PLANNING",
          pauseReason: null,
        });
      }
    },
  );

  it("drains an already admitted reference without starting art while scripting is paused", async () => {
    const { t, native, media } = await setup(fixture, 300);
    const job = t.runs.job(t.context, t.run.id);
    await t.engine.process(job);
    const run = await t.store.get(t.context, t.run.id);
    // Simulate a reference accepted by the pre-gate worker before it stopped.
    vi.spyOn(native.image, "poll").mockResolvedValueOnce("running");
    const reference = vi.spyOn(native.image, "submit");
    const key = "reference:pre-gate";
    await media.jobs.tick(
      t.context,
      run,
      key,
      native.image,
      { prompt: "Leaf" },
      imageCallCents(),
      defaultProviderModels.image,
      "art-director:v2",
    );
    const step = await t.db.videoRunStep.findFirstOrThrow({
      where: { runId: run.id, key: `media:${key}` },
    });
    expect(step.state).toBe("WAITING_EXTERNAL");
    await t.engine.process(job);
    const enqueue = vi.fn<RunsQueue["enqueue"]>().mockResolvedValue(undefined);
    t.runs.queue = Object.assign(Object.create(RunsQueue.prototype), { enqueue });
    await t.engine.recover({ settlementsOnly: true });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ stepId: step.id, collectOnly: true }),
      expect.any(Number),
    );
    await t.engine.process(enqueue.mock.calls[0]![0]);
    expect(reference).toHaveBeenCalledOnce();
    expect(await t.db.videoRunStep.findUnique({ where: { id: step.id } })).toMatchObject({
      state: "SUCCEEDED",
      costMinor: imageCallCents(),
    });
    expect(await t.store.get(t.context, run.id)).toMatchObject({
      state: "SCRIPTING",
      pauseReason: "BUDGET_CAP",
    });
  });
});
