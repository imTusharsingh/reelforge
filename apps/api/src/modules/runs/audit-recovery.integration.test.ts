import { scriptFixture } from "../script/planning.fixture.js";
import { reaskTextAttempt } from "../usage-budget/text-attempt-owner.js";
import { expect, it, vi } from "vitest";
import {
  GeminiText,
  Interactions,
  ProviderHttp,
  type TextSpec,
  type TextCompletion,
} from "@reelforge/ai-providers";
import { bindMedia } from "../composition/media-bindings.fixture.js";
import { fakeMediaPorts } from "../composition/media-recovery.fixture.js";
import { generating, runsFixture } from "./runs.fixture.js";

const fixture = runsFixture();
const test = it.skipIf(!process.env.DATABASE_URL);

test("settles an invalid completed interaction with usage and never submits it again", async () => {
  const t = await fixture.tenant();
  const job = t.runs.job(t.context, t.run.id);
  await t.engine.process(job);
  const run = await t.store.get(t.context, t.run.id);
  const native = fakeMediaPorts(
    t.context.workspaceId,
    t.storage,
    {
      clip: Buffer.alloc(0),
      image: Buffer.alloc(0),
      audio: Buffer.alloc(0),
    },
    [],
  );
  const { accounts } = bindMedia(t, native);
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
    Response.json({
      status: "completed",
      usage: { input_tokens: 12 },
      steps: [{ type: "model_output", content: [{ type: "text", text: "{invalid" }] }],
    }),
  );
  const port = new GeminiText(
    new Interactions(
      new ProviderHttp(
        "AIza" + "aB1".repeat(12),
        "gemini",
        fetcher,
        undefined,
        async (url, init, sent) => {
          await sent();
          return fetcher(url, { ...init, method: "POST" });
        },
      ),
      {
        save: async (): Promise<never> => {
          throw new Error("Unexpected storage");
        },
      },
    ),
    "fixture-text",
  );
  const step = await accounts.begin(
    t.context,
    run,
    "media:text:scriptwriter",
    {},
    7,
    "fixture-text",
    true,
  );
  const submit = (sent: () => Promise<void>): ReturnType<typeof port.completePaid> =>
    port.completePaid(
      {
        prompt: "Fixture",
        jsonSchema: {},
        parse: (value) => value,
      },
      step.idempotencyKey,
      sent,
    );
  await expect(accounts.dispatchTextAttempt(t.context, step, submit)).rejects.toMatchObject({
    providerJobId: null,
    dispatchKey: step.idempotencyKey,
  });
  await expect(accounts.dispatchTextAttempt(t.context, step, submit)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledOnce();
  const message = expect.stringMatching(/JSON/);
  expect(await t.db.videoRunStep.findUniqueOrThrow({ where: { id: step.id } })).toMatchObject({
    state: "FAILED",
    error: { code: "PROVIDER_INVALID_OUTPUT", message, rawOutputPreview: "{invalid" },
  });
  expect(
    await t.db.textAttemptEvidence.findFirstOrThrow({
      where: { workspaceId: t.context.workspaceId, attemptId: step.id, kind: "SUCCEEDED" },
    }),
  ).toMatchObject({
    data: { usable: false, validationError: message, rawOutputPreview: "{invalid" },
  });
  expect(await t.db.providerRequest.findFirst({ where: { correlationId: step.id } })).toMatchObject(
    {
      status: "FAILED",
      errorCode: "PROVIDER_INVALID_OUTPUT",
      actualCost: null,
      usage: { input_tokens: 12 },
      responseMetadata: { dispatchKey: step.idempotencyKey, costKnown: false },
    },
  );
  expect(
    await t.db.usageReservation.findMany({ where: { workspaceId: t.context.workspaceId } }),
  ).toMatchObject([{ status: "COMMITTED", committedMinor: 7n }]);
  expect(await t.store.get(t.context, t.run.id)).toMatchObject({
    state: "FAILED",
    pauseReason: "PROVIDER_INVALID_OUTPUT",
  });
});

test("explicit resume after clearing an emergency stop preserves GENERATING", async () => {
  const t = await fixture.tenant();
  const run = await generating(t);
  const job = t.runs.job(t.context, run.id);
  t.stop.stopped = true;
  await expect(t.engine.process(job)).rejects.toThrow("halted");
  await expect(t.control.resume(t.context, run.id)).rejects.toThrow("halted");
  t.stop.stopped = false;
  await t.control.resume(t.context, run.id);
  expect(await t.store.get(t.context, run.id)).toMatchObject({
    state: "GENERATING",
    pauseReason: null,
  });
});

test("the owner can re-ask the director once while its original reservation stays held", async () => {
  vi.stubEnv("GEMINI_TEXT_MODEL", "fixture-text");
  const t = await fixture.tenant(
    "L2",
    30,
    { providerId: "gemini", voiceId: "fixture", language: "English", pace: 1 },
    false,
  );
  const job = t.runs.job(t.context, t.run.id);
  const native = fakeMediaPorts(
    t.run.workspaceId,
    t.storage,
    { clip: Buffer.alloc(0), image: Buffer.alloc(0), audio: Buffer.alloc(0) },
    [],
  );
  const keys: string[] = [];
  native.text.completePaid = async <T>(
    spec: TextSpec<T>,
    key: string,
    sent?: () => Promise<void>,
  ): Promise<TextCompletion<T>> => {
    await sent?.();
    keys.push(key);
    if (key.includes("media:text:director")) throw new Error("director timeout");
    return {
      dispatchKey: key,
      providerJobId: null,
      usage: {},
      output: spec.parse(scriptFixture()),
    };
  };
  bindMedia(t, native);
  await t.engine.process(job);
  await expect(t.engine.process(job)).rejects.toThrow("director timeout");
  const director = { runId: t.run.id, key: "media:text:director" };
  const step = await t.db.videoRunStep.findFirstOrThrow({ where: director });
  const writer = await t.db.videoRunStep.findFirstOrThrow({
    where: { runId: t.run.id, key: "media:text:scriptwriter", state: "SUCCEEDED" },
  });
  await t.engine.process(job);
  expect(keys).toEqual([writer.idempotencyKey, step.idempotencyKey]);
  const reask = (stepId: string): Promise<void> =>
    reaskTextAttempt(t.runs, t.context, t.run.id, stepId);
  await expect(
    reaskTextAttempt(t.runs, { ...t.context, role: "EDITOR" }, t.run.id, step.id),
  ).rejects.toThrow("owner");
  await expect(t.control.abandonTerminalText(t.context, t.run.id, step.id)).rejects.toThrow(
    "re-ask",
  );
  const envelope = await t.db.budgetEnvelope.create({
    data: {
      workspaceId: t.run.workspaceId,
      runId: t.run.id,
      currency: "USD",
      targetMinor: 40,
      hardCapMinor: 40,
      baseEstimateMinor: 40,
      reshootReserveMinor: 0,
      reservedMinor: 17,
      spentMinor: 17,
      route: "PRIMARY",
    },
  });
  await expect(reask(step.id)).rejects.toThrow("BUDGET_CAP");
  await t.db.budgetEnvelope.update({
    where: { id: envelope.id },
    data: { hardCapMinor: 800, baseEstimateMinor: 200 },
  });
  await reask(step.id);
  await reask(step.id);
  const replacement = await t.db.videoRunStep.findFirstOrThrow({
    where: { ...director, attempt: 2 },
  });
  expect(replacement).toMatchObject({
    state: "PENDING",
    input: step.input,
    output: { reaskOf: step.id },
  });
  expect(await t.store.get(t.context, t.run.id)).toMatchObject({
    state: "SCRIPTING",
    pauseReason: null,
  });
  await expect(t.engine.process(job)).rejects.toThrow("director timeout");
  await expect(reask(replacement.id)).rejects.toThrow("limit");
  expect(keys).toEqual([writer.idempotencyKey, step.idempotencyKey, replacement.idempotencyKey]);
  expect(await t.db.videoRunStep.findUniqueOrThrow({ where: { id: writer.id } })).toEqual(writer);
  expect(
    await t.db.videoRunStep.findMany({
      where: { runId: t.run.id, key: { in: ["SCRIPTING", "planning:manifest:v1"] } },
    }),
  ).toMatchObject([{ state: "RUNNING" }, { state: "RUNNING" }]);
  expect(
    await t.db.usageReservation.findMany({
      where: { correlationId: { in: [step.id, replacement.id] } },
      orderBy: { createdAt: "asc" },
    }),
  ).toMatchObject(
    [step, replacement].map((attempt) => ({
      correlationId: attempt.id,
      status: "RESERVED",
      committedMinor: null,
    })),
  );
  expect(await t.db.budgetEnvelope.findUniqueOrThrow({ where: { id: envelope.id } })).toMatchObject(
    { reservedMinor: 34, spentMinor: 17 },
  );
});

test("a re-asked script repair retains its original writer and stops after another invalid script", async () => {
  vi.stubEnv("GEMINI_TEXT_MODEL", "fixture-text");
  const t = await fixture.tenant(
    "L2",
    30,
    {
      providerId: "gemini",
      voiceId: "fixture",
      language: "English",
      pace: 1,
    },
    false,
  );
  const native = fakeMediaPorts(
    t.run.workspaceId,
    t.storage,
    {
      clip: Buffer.alloc(0),
      image: Buffer.alloc(0),
      audio: Buffer.alloc(0),
    },
    [],
  );
  const keys: string[] = [];
  native.text.completePaid = async <T>(
    spec: TextSpec<T>,
    key: string,
    sent?: () => Promise<void>,
  ): Promise<TextCompletion<T>> => {
    await sent?.();
    keys.push(key);
    if (keys.length === 2) throw new Error("repair timeout");
    return {
      dispatchKey: key,
      output: spec.parse({ ...scriptFixture(), hook: "leaf ".repeat(11) }),
      providerJobId: null,
      usage: {},
    };
  };
  const { planning } = bindMedia(t, native);
  await t.engine.process(t.runs.job(t.context, t.run.id));
  const run = await t.store.get(t.context, t.run.id);
  await expect(planning.plan(t.context, run, t.brief)).rejects.toThrow("repair timeout");
  const where = { runId: run.id, key: "media:text:scriptwriter" };
  const original = await t.db.videoRunStep.findFirstOrThrow({ where: { ...where, attempt: 1 } });
  const repair = await t.db.videoRunStep.findFirstOrThrow({ where: { ...where, attempt: 2 } });
  await reaskTextAttempt(t.runs, t.context, run.id, repair.id);
  await expect(planning.plan(t.context, run, t.brief)).rejects.toThrow();
  const replacement = await t.db.videoRunStep.findFirstOrThrow({ where: { ...where, attempt: 3 } });
  expect(replacement).toMatchObject({
    state: "FAILED",
    input: { spec: { repairOf: original.id } },
    error: { code: "SCRIPT_VALIDATION" },
  });
  expect(replacement.input).toEqual(repair.input);
  expect(await t.store.get(t.context, run.id)).toMatchObject({
    state: "FAILED",
    pauseReason: "SCRIPT_VALIDATION",
  });
  expect(keys).toEqual([
    original.idempotencyKey,
    repair.idempotencyKey,
    replacement.idempotencyKey,
  ]);
});

test("reports effective Brief caps in both spend views", async () => {
  const t = await fixture.tenant();
  const policy = {
    ...t.brief.budgetPolicy,
    targetMinor: 300,
    hardCapMinor: 400,
    dailyLimitMinor: 400,
    monthlyLimitMinor: 400,
  };
  await t.db.channelBrief.create({
    data: {
      workspaceId: t.context.workspaceId,
      channelId: t.run.channelId,
      version: 2,
      document: { ...t.brief, version: 2, budgetPolicy: policy },
    },
  });
  const cap = { channelId: t.run.channelId, dailyLimitMinor: 400, monthlyLimitMinor: 400 };
  const expected = expect.arrayContaining([
    expect.objectContaining({
      effectiveBriefCaps: expect.arrayContaining([expect.objectContaining(cap)]),
    }),
  ]);
  expect(await t.usage.listBudgets(t.context)).toEqual(expected);
  expect((await t.usage.usageSummary(t.context, {})).budgets).toEqual(expected);
});
