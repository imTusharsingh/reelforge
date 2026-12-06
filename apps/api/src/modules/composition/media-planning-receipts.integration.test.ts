import { DirectorShotsSchema } from "../script/director-shots.js";
import { DirectorSubmitted } from "../usage-budget/text-attempt-runtime.js";
import { dispatchPlanningText } from "../scene-media/planning-text-dispatch.js";
import { GeminiText, Interactions, ProviderHttp } from "@reelforge/ai-providers";
import { MediaReceiptSchema, words } from "@reelforge/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runsFixture } from "../runs/runs.fixture.js";
import { planningFixture, scriptFixture, shotsFixture } from "../script/planning.fixture.js";
import { PlanningPromptService } from "../config/planning-prompt.service.js";
import { bindMedia } from "./media-bindings.fixture.js";
import { fakeMediaPorts } from "./media-recovery.fixture.js";

const narrator = {
  providerId: "gemini" as const,
  voiceId: "fixture-voice",
  language: "English",
  pace: 1,
};
const image = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/xsAAwMCAO+/p1sAAAAASUVORK5CYII=",
  "base64",
);
const roles = ["scriptwriter", "director", "art-director"] as const;

function completed(value: unknown, id: string | null): Response {
  return Response.json({
    ...(id === null ? {} : { id }),
    status: "completed",
    usage: { total_input_tokens: 25, total_output_tokens: 10 },
    steps: [{ type: "model_output", content: [{ type: "text", text: JSON.stringify(value) }] }],
  });
}

describe.skipIf(!process.env.DATABASE_URL)("exported planning text receipts", () => {
  const fixture = runsFixture();
  afterEach(() => vi.unstubAllEnvs());

  it.each(["none", "hook", "captions"] as const)(
    "saves planning receipts with a local dispatch reference (script repair: %s)",
    async (scenario) => {
      const repair = scenario !== "none";
      vi.stubEnv("GEMINI_TEXT_MODEL", "fixture-text");
      vi.stubEnv("GEMINI_IMAGE_MODEL", "fixture-image");
      const t = await fixture.tenant("L2", 30, narrator, false);
      const script = scriptFixture();
      const shots = shotsFixture({ ...planningFixture(), runId: t.run.id, brief: t.brief }).map(
        (shot) => ({ ...shot, id: "not-a-uuid", workspaceId: "untrusted", durationSeconds: 5 }),
      );
      const native = fakeMediaPorts(
        t.context.workspaceId,
        t.storage,
        { image, audio: Buffer.alloc(0), clip: Buffer.alloc(0) },
        [],
      );
      const http = vi.fn<typeof fetch>();
      if (scenario === "hook")
        http.mockResolvedValueOnce(completed({ ...script, hook: "leaf ".repeat(11) }, null));
      if (scenario === "captions") {
        const beat = Array<string>(28).fill("interplanetary").join(" ");
        const long = { ...script, beats: [beat, beat, beat] };
        long.wordCount = words([long.hook, ...long.beats, long.payoff, long.cta].join(" "));
        expect(long.wordCount).toBeLessThanOrEqual(105);
        http.mockResolvedValueOnce(completed(long, null));
      }
      http
        .mockResolvedValueOnce(completed(script, null))
        .mockResolvedValueOnce(Response.json({ id: "google-director", status: "in_progress" }))
        .mockResolvedValueOnce(completed(shots, "google-director"))
        .mockResolvedValueOnce(
          completed(
            { character: null, styleFrame: "Leaves", keyframePrompts: shots.map(() => "Leaf") },
            null,
          ),
        );
      native.text = new GeminiText(
        new Interactions(
          new ProviderHttp(
            "AIza" + "abc".repeat(12),
            "gemini",
            http,
            undefined,
            async (url, init, sent) => {
              await sent();
              return http(url, { ...init, method: "POST" });
            },
          ),
          {
            save: async (): Promise<never> => {
              throw new Error("Text response must not fetch a provider artifact");
            },
          },
        ),
        "fixture-text",
      );
      const { access, planning } = bindMedia(t, native);
      const prompts = access.modules.get(PlanningPromptService, { strict: false });
      const capture = prompts.capture.bind(prompts);
      vi.spyOn(prompts, "capture").mockImplementation(async (...args) => {
        const captured = await capture(...args);
        return captured.receipt.role === "director"
          ? { ...captured, receipt: { ...captured.receipt, version: 3 } }
          : captured;
      });
      await t.engine.process(t.runs.job(t.context, t.run.id));
      const run = await t.store.get(t.context, t.run.id);
      expect(run.state).toBe("SCRIPTING");
      await expect(planning.plan(t.context, run, t.brief)).rejects.toBeInstanceOf(
        DirectorSubmitted,
      );
      const result = await planning.plan(t.context, run, t.brief);
      const posts = http.mock.calls.filter(([, init]) => init?.method === "POST");
      const gets = http.mock.calls.filter(([, init]) => init?.method === "GET");
      expect(gets).toHaveLength(1);
      expect(String(gets[0]?.[0])).toMatch(/\/interactions\/google-director$/);
      expect(result.script).toEqual(script);
      expect(result.manifest.shots).toHaveLength(6);
      expect(new Set(result.manifest.shots.map((shot) => shot.id)).size).toBe(6);
      expect(
        result.manifest.shots.map(({ workspaceId, runId }) => ({ workspaceId, runId })),
      ).toEqual(Array(6).fill({ workspaceId: t.context.workspaceId, runId: run.id }));

      for (const [index, role] of roles.entries()) {
        const key = `media:text:${role}`;
        const step = await t.db.videoRunStep.findFirstOrThrow({
          where: { runId: run.id, key, state: "SUCCEEDED" },
        });
        expect(step.state).toBe("SUCCEEDED");
        const receipt = MediaReceiptSchema.parse(
          (step.output as { result: { receipt: unknown } }).result.receipt,
        );
        expect(receipt).toMatchObject({
          key,
          dispatchKey: step.idempotencyKey,
          providerJobId: role === "director" ? "google-director" : null,
          costBasis: "RESERVATION",
          costMinor: step.costMinor,
        });
        const init = posts[index + Number(repair)]?.[1];
        expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(receipt.dispatchKey);
        expect(JSON.parse(String(init?.body))).toMatchObject({
          store: role === "director",
          background: role === "director",
        });
      }

      expect(await planning.plan(t.context, run, t.brief)).toEqual(result);
      expect(http).toHaveBeenCalledTimes(4 + Number(repair));
      if (repair) {
        const repairBody = String(http.mock.calls[1]![1]?.body);
        expect(repairBody).toContain(
          scenario === "captions" ? "readable caption duration" : "at most 10 words",
        );
        if (scenario === "captions")
          expect(repairBody).toContain("materially fewer spoken characters");
        const writers = await t.db.videoRunStep.findMany({
          where: { runId: run.id, key: "media:text:scriptwriter" },
          orderBy: { attempt: "asc" },
        });
        expect(writers).toMatchObject([
          { state: "FAILED", costMinor: 17 },
          { state: "SUCCEEDED", costMinor: 17 },
        ]);
        expect(writers[0]!.idempotencyKey).not.toBe(writers[1]!.idempotencyKey);
        expect(
          await t.db.usageReservation.findMany({
            where: { correlationId: { in: writers.map((step) => step.id) } },
          }),
        ).toMatchObject(Array(2).fill({ status: "COMMITTED", committedMinor: 17n }));
      }
    },
  );

  it("uses the pinned v2 director schema even when the current caller requests drafts", async () => {
    const t = await fixture.tenant("L2", 30, narrator, false);
    await t.engine.process(t.runs.job(t.context, t.run.id));
    const run = await t.store.get(t.context, t.run.id);
    const shots = shotsFixture({ ...planningFixture(), runId: run.id, brief: t.brief });
    const native = fakeMediaPorts(
      run.workspaceId,
      t.storage,
      { image, audio: Buffer.alloc(0), clip: Buffer.alloc(0) },
      [shots],
    );
    const { access, accounts, ports } = bindMedia(t, native);
    const prompts = access.modules.get(PlanningPromptService, { strict: false });
    const { receipt } = await prompts.capture(t.context, run.channelId, "director");
    const promptVersion = { ...receipt, version: 2 as const };
    const step = await accounts.begin(
      t.context,
      run,
      "media:text:director",
      {
        promptVersion,
        prompt: "pinned director prompt",
      },
      17,
      "fixture-text",
      true,
    );
    const result = await dispatchPlanningText(ports, accounts, t.context, run, step, {
      workspaceId: run.workspaceId,
      runId: run.id,
      idempotencyKey: step.idempotencyKey,
      modelId: "fixture-text",
      schema: DirectorShotsSchema,
      prompt: "pinned director prompt",
      promptVersion,
    });
    expect(result.output).toEqual(shots);
    expect(result.dispatchKey).toBe(step.idempotencyKey);
  });

  it("replays the v2 writer and director before shot persistence with their exact narration", async () => {
    vi.stubEnv("GEMINI_TEXT_MODEL", "fixture-text");
    vi.stubEnv("GEMINI_IMAGE_MODEL", "fixture-image");
    const t = await fixture.tenant("L2", 30, { ...narrator, pace: 1.2 }, false);
    const script = scriptFixture();
    const hook = "The leaves above our heads conceal a colorful secret every autumn";
    script.wordCount += words(hook) - words(script.hook);
    script.hook = hook;
    const shots = shotsFixture({ ...planningFixture(), runId: t.run.id, brief: t.brief }).map(
      (shot, i) => ({
        ...shot,
        workspaceId: t.run.workspaceId,
        durationSeconds: 5,
        voLine: i === 0 ? hook : shot.voLine,
      }),
    );
    const native = fakeMediaPorts(
      t.run.workspaceId,
      t.storage,
      { image, clip: Buffer.alloc(0), audio: Buffer.alloc(0) },
      [{ character: null, styleFrame: "Leaves", keyframePrompts: shots.map(() => "Leaf") }],
    );
    const { accounts, planning, access } = bindMedia(t, native);
    await t.engine.process(t.runs.job(t.context, t.run.id));
    const run = await t.store.get(t.context, t.run.id);
    const prompts = access.modules.get(PlanningPromptService, { strict: false });
    const pinned = [];
    for (const role of ["scriptwriter", "director"] as const) {
      const { receipt: promptVersion } = await prompts.capture(t.context, run.channelId, role);
      pinned.push(promptVersion);
      const step = await accounts.begin(
        t.context,
        run,
        `media:text:${role}`,
        { promptVersion },
        17,
        "fixture-text",
        true,
      );
      const result = await accounts.dispatchTextAttempt(t.context, step, async (sent) => {
        await sent();
        return {
          dispatchKey: step.idempotencyKey,
          providerJobId: null,
          usage: {},
          output: role === "scriptwriter" ? script : shots,
        };
      });
      await accounts.complete(t.context, step, { ...result, promptVersion });
    }
    const capture = prompts.capture.bind(prompts);
    vi.spyOn(prompts, "capture").mockImplementation(async (...args) => {
      const captured = await capture(...args);
      return args[2] === "scriptwriter"
        ? { ...captured, receipt: { ...captured.receipt, version: 3 } }
        : captured;
    });
    const text = vi.spyOn(native.text, "complete");
    const replay = await planning.plan(t.context, run, t.brief);
    expect(replay.script).toEqual(script);
    expect(replay.manifest.prompts.slice(0, 2)).toEqual(pinned);
    expect(replay.manifest.shots.map((s) => s.voLine)).toEqual(shots.map((s) => s.voLine));
    expect(await t.db.shotSpec.count({ where: { runId: run.id } })).toBe(shots.length);
    expect(text).toHaveBeenCalledOnce();
    expect(text.mock.calls[0]![1]).toContain("media:text:art-director");
    expect(
      await t.db.videoRunStep.count({
        where: { runId: run.id, key: { in: ["media:text:scriptwriter", "media:text:director"] } },
      }),
    ).toBe(2);
  });
});
