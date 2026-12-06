import { assert, describe, expect, it, vi } from "vitest";
import {
  PlanningFormatSchema,
  PlanningScriptSchema,
  planningTranscript,
  validatePlanningScript,
  words,
} from "@reelforge/contracts";
import { planningPrompts } from "../config/planning-prompts.js";
import { ScriptwriterService, DirectorService } from "./planning-agents.js";
import { context, planningFixture, scriptFixture, shotsFixture } from "./planning.fixture.js";
import {
  directorExclusionLabels,
  screenPlanningContent,
  validatePlanningAccess,
} from "./planning-guardrails.js";
import type { TextPort } from "../reference-library/planning.ports.js";
import type { PlanningPromptService } from "../config/planning-prompt.service.js";
const prompts = {
  format: vi.fn().mockResolvedValue({
    version: 1,
    structure: { opening: "hook", body: "beats", closing: "cta" },
  }),
  capture: vi.fn().mockResolvedValue({ prompt: "instructions", receipt: { version: 2 } }),
} as unknown as PlanningPromptService;
describe("V4 structured planning", () => {
  it.each(PlanningFormatSchema.options)(
    "accepts recorded script and director fixtures for %s",
    async (format) => {
      const request = planningFixture();
      request.format = format;
      const generate = vi
        .fn()
        .mockResolvedValueOnce(scriptFixture())
        .mockResolvedValueOnce(shotsFixture(request));
      const written = await new ScriptwriterService({ generate }, prompts).write(context, request);
      const directed = await new DirectorService({ generate }, prompts).direct(
        context,
        request,
        written.script,
      );
      expect(directed.shots).toHaveLength(6);
      expect(directed.shots.reduce((sum, shot) => sum + shot.durationSeconds, 0)).toBe(45);
      expect(generate).toHaveBeenCalledTimes(2);
    },
  );
  it("assigns stable server-owned shot identities even when a director returns malformed IDs", async () => {
    const request = planningFixture();
    const drafts = shotsFixture(request).map((shot) => ({
      ...shot,
      id: "not-a-uuid",
      workspaceId: "wrong-workspace",
      runId: "wrong-run",
      ordinal: 90,
    }));
    const capture = vi.fn().mockResolvedValue({ prompt: "draft only", receipt: { version: 3 } });
    const generate = vi.fn().mockResolvedValue(drafts);
    const director = new DirectorService({ generate }, {
      capture,
    } as unknown as PlanningPromptService);
    const first = await director.direct(context, request, scriptFixture());
    const replay = await director.direct(context, request, scriptFixture());
    expect(first.shots).toEqual(replay.shots);
    expect(first.shots.map((s) => s.ordinal)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(new Set(first.shots.map((s) => s.id)).size).toBe(6);
    for (const shot of first.shots) {
      expect(shot.id).toMatch(/^[a-f0-9-]{36}$/);
      expect(shot).toMatchObject({ workspaceId: request.brief.workspaceId, runId: request.runId });
    }
    const parsed = generate.mock.calls[0]![0].schema.parse(drafts);
    expect(parsed[0]).not.toHaveProperty("id");
    expect(parsed[0]).not.toHaveProperty("workspaceId");
  });
  it.each([
    { hook: "" },
    { cta: "" },
    { beats: ["one"] },
    { beats: Array(6).fill("beat") },
    { hook: "word ".repeat(21) },
    { cta: "word ".repeat(16) },
    { wordCount: 999 },
    { payoff: "word ".repeat(200) },
  ])("rejects malformed scripts: %j", (patch) => {
    expect(() =>
      validatePlanningScript({ ...scriptFixture(), ...patch }, planningFixture()),
    ).toThrow();
  });
  it.each([10, 11])("applies the prompted word limit to a %i-word hook", (length) => {
    const request = planningFixture();
    const script = { ...scriptFixture(), hook: Array<string>(length).fill("leaf").join(" ") };
    script.wordCount = words(planningTranscript(script));
    expect(planningPrompts.scriptwriter.sections.instructions).toContain("at most 10 words");
    expect(PlanningScriptSchema.safeParse(script).success).toBe(length === 10);
    if (length === 10) expect(validatePlanningScript(script, request)).toEqual(script);
    else expect(() => validatePlanningScript(script, request)).toThrow("at most 10 words");
  });
  it("enforces duration budget and Brief language", () => {
    const request = planningFixture();
    request.brief.narratorVoice!.pace = 0.1;
    expect(() => validatePlanningScript(scriptFixture(), request)).toThrow("duration budget");
    request.brief.narratorVoice!.pace = 1;
    request.brief.targetDurationSeconds = 3;
    expect(() => validatePlanningScript(scriptFixture(), request)).toThrow("duration budget");
    request.brief.targetDurationSeconds = 45;
    request.brief.languages.script = "Hindi";
    expect(() => validatePlanningScript(scriptFixture(), request)).toThrow("Brief language");
  });
  it.each([30, 45])("sets a spoken ending for a %is explainer", async (duration) => {
    const request = planningFixture();
    request.brief.targetDurationSeconds = duration;
    const generate = vi.fn().mockResolvedValue(scriptFixture());
    await new ScriptwriterService({ generate }, prompts).write(context, request);
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining(`last spoken word at ${duration - 2} seconds`),
      }),
    );
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining(
          `aim for at most ${duration === 30 ? 476 : 731} characters`,
        ),
      }),
    );
  });
  it("prompts and validates the same pace-adjusted narration limit", async () => {
    const request = planningFixture();
    request.brief.targetDurationSeconds = 30;
    request.brief.narratorVoice!.pace = 0.75;
    const script = {
      ...scriptFixture(),
      hook: "Look",
      beats: ["a", "b", "c"],
      payoff: "go ".repeat(75),
      cta: "Watch",
      wordCount: 80,
    };
    const generate = vi.fn().mockResolvedValue(script);
    await expect(
      new ScriptwriterService({ generate }, prompts).write(context, request),
    ).rejects.toThrow("Script exceeds narration duration budget");
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining("at most 79 words for the entire narration"),
      }),
    );
    expect(
      validatePlanningScript({ ...script, payoff: "go ".repeat(74), wordCount: 79 }, request)
        .wordCount,
    ).toBe(79);
  });
  it.each([
    "Elon Musk explores space",
    "Show real\tpeople",
    "An AI doctor gives health advice",
    "An AI\ndoctor gives health advice",
    "AI finance advisor recommends stocks",
    "violence",
    "gambling",
    "music with lyrics",
    "in the style of an artist",
  ])("blocks before provider dispatch: %s", async (idea) => {
    const request = planningFixture();
    request.idea = idea;
    const generate = vi.fn();
    await expect(
      new ScriptwriterService({ generate }, prompts).write(context, request),
    ).rejects.toThrow();
    expect(generate).not.toHaveBeenCalled();
  });
  it("allows a factory robot topic for an audience of lawyers", async () => {
    const request = planningFixture();
    request.idea = "How to build a factory robot";
    request.brief.topic = request.idea;
    request.brief.niche = "Practical mechanical engineering for first-year university students";
    request.brief.audience = "Lawyer working on factory safety";
    const script = scriptFixture();
    const generate = vi.fn().mockResolvedValue(script);
    const result = await new ScriptwriterService({ generate }, prompts).write(context, request);
    expect(result.script).toEqual(script);
    expect(generate).toHaveBeenCalledOnce();
  });
  it("screens outputs and rejects foreign and viewer requests", () => {
    const request = planningFixture();
    expect(() => screenPlanningContent(request, "Taylor Swift")).toThrow();
    expect(() => validatePlanningAccess({ ...context, role: "VIEWER" }, request)).toThrow();
    expect(() => validatePlanningAccess({ ...context, workspaceId: "foreign" }, request)).toThrow();
    request.brief.narratorVoice = null;
    expect(() => validatePlanningAccess(context, request)).toThrow("narrator");
  });
  it.each([
    ["depiction", "real people", false],
    ["depiction", "brands", false],
    ["depiction", "celebrities", false],
    ["exclusion", "real people", true],
    ["exclusion", "brands", true],
    ["exclusion", "celebrities", true],
    ["exclusion", "no brand logos, show a Pepsi can", false],
    ["exclusion", "no brand logos, no Pepsi logos", false],
    ["exclusion", "no brand logos and show a red circle", false],
    ["exclusion", "no real people, brands, or celebrities.", true],
    ["exclusion", "no real people, brands, or show a red circle.", false],
    ["exclusion", "no brand logos or watermarks.", true],
    ["exclusion", "brand logo, no people, logos, or text.", true],
    ["exclusion", "blurry\nno\tbrands", true],
    ["depiction", "show real  people", false],
  ] as const)("screens %s text %j (accepted: %s)", (kind, content, accepted) => {
    const screen = (): void => screenPlanningContent(planningFixture(), content, kind);
    if (accepted) expect(screen).not.toThrow();
    else expect(screen).toThrow("Real people and brands are prohibited");
  });
  it.each([
    ["brand logos", "brand  logos"],
    ["brand logos", "brand\tlogos"],
    ["brand\tlogos", "brand logos"],
    ["low resolution", "low resolution"],
  ])("applies Brief ban %j before exempting exclusion %j", (ban, label) => {
    const request = planningFixture();
    request.brief.styleBible.bannedVisuals = [ban];
    expect(() => screenPlanningContent(request, `blurry, no ${label}`, "exclusion")).toThrow(
      "Banned topic or visual",
    );
  });
  it.each([
    ["no real people or brand logos.", null, true],
    ["brand logo, motion blur", null, true],
    ["brand logo, text", null, true],
    ["no real recognizable celebrity faces; fingerprints, low-res, distorted hands.", null, true],
    ["poor rendering, smudges, brand logo and low-poly.", null, true],
    ["recognizable celebrity faces, low resolution, add a blue circle", null, false],
    ["poor rendering, real recognizable celebrity faces, Disney", null, false],
    ["brand logo, fingerprints, show a real person", null, false],
    ["blurry, no celebrities; no real people, no brand logos.", null, true],
    ["no real people or brand logos.", "A crowd of real people", false],
    ["no real people or brand logos.", "A crowd of real\tpeople", false],
    ["no real people, no Nike logos.", null, false],
    ["no Taylor Swift likeness.", null, false],
    ["no brand logos and show a red circle", null, false],
  ] as const)(
    "screens director output with exclusion %j and motion %j (accepted: %s)",
    async (negativePrompt, motion, accepted) => {
      const request = planningFixture();
      request.brief.targetDurationSeconds = 30;
      const shots = shotsFixture(request).map((shot) => ({ ...shot, durationSeconds: 5 }));
      shots[0]!.negativePrompt = negativePrompt;
      if (motion) shots[0]!.motionPrompt = motion;
      const capture = vi
        .fn()
        .mockResolvedValue({ prompt: "director template", receipt: { version: 3 } });
      const generate = vi.fn<TextPort["generate"]>().mockResolvedValue(shots);
      const result = new DirectorService({ generate }, {
        capture,
      } as unknown as PlanningPromptService).direct(context, request, scriptFixture());
      if (accepted) {
        const directed = await result;
        expect(directed.shots).toHaveLength(6);
        expect(directed.shots[0]?.negativePrompt).toBe(negativePrompt);
      } else {
        await expect(result).rejects.toThrow("Real people and brands are prohibited");
      }
      expect(generate).toHaveBeenCalledTimes(1);
      const { prompt, schema, validateOutput } = generate.mock.calls[0]![0];
      expect(prompt).toContain("Keep real-person likenesses and branding out of generated visuals");
      expect(prompt).toContain(
        `comma-separated generic labels from this list.\n${directorExclusionLabels}\n`,
      );
      expect(prompt).toContain("Copy the supplied narration verbatim into voLine");
      expect(prompt).toContain("Omit any exclusion label that matches a Brief ban");
      assert(typeof validateOutput === "function", "Director must supply provider validation");
      const parsed = schema.parse(shots);
      const validateAtProvider = (): void => validateOutput(parsed, 3);
      if (accepted) expect(validateAtProvider).not.toThrow();
      else expect(validateAtProvider).toThrow("Real people and brands are prohibited");
    },
  );
  it("rejects bad shot durations before media", async () => {
    const request = planningFixture();
    const shots = shotsFixture(request);
    shots[0]!.durationSeconds = 3;
    await expect(
      new DirectorService({ generate: vi.fn().mockResolvedValue(shots) }, prompts).direct(
        context,
        request,
        scriptFixture(),
      ),
    ).rejects.toThrow("duration mismatch");
    shots[0]!.durationSeconds = 11;
    await expect(
      new DirectorService({ generate: vi.fn().mockResolvedValue(shots) }, prompts).direct(
        context,
        request,
        scriptFixture(),
      ),
    ).rejects.toThrow();
  });
  it("rejects non-720p storyboard shots before media", async () => {
    const request = planningFixture();
    const shots = shotsFixture(request);
    shots[0] = { ...shots[0]!, width: 1080, height: 1920 };
    await expect(
      new DirectorService({ generate: vi.fn().mockResolvedValue(shots) }, prompts).direct(
        context,
        request,
        scriptFixture(),
      ),
    ).rejects.toThrow("Planning shots must be 720 × 1280");
  });
});

it("rejects a 99-word script that fits the narration budget but cannot fit readable captions", async () => {
  const request = planningFixture();
  request.brief.targetDurationSeconds = 30;
  const beat = [
    ...Array<string>(16).fill("spacecraft"),
    ...Array<string>(14).fill("astronaut"),
  ].join(" ");
  const script = {
    ...scriptFixture(),
    beats: [beat, beat, beat],
    payoff: "Interplanetary",
    wordCount: 0,
  };
  script.cta = "Watch trees grow now";
  script.wordCount = words(planningTranscript(script));
  expect(script.wordCount).toBe(99);
  expect(planningTranscript(script).replace(/\s/gu, "")).toHaveLength(906);
  expect(() => validatePlanningScript(script, request)).toThrow("readable caption duration");
  expect(validatePlanningScript(scriptFixture(), request)).toEqual(scriptFixture());
  request.brief.targetDurationSeconds = 45;
  expect(() => validatePlanningScript(script, request)).toThrow("readable caption duration");
  expect(validatePlanningScript(scriptFixture(), request)).toEqual(scriptFixture());
  const generate = vi.fn();
  await expect(
    new DirectorService({ generate }, prompts).direct(context, request, script),
  ).rejects.toThrow("readable caption duration");
  expect(generate).not.toHaveBeenCalled();
});

it("rejects a 30s plan that only fits if the renderer could split its natural phrases", async () => {
  const line = (count: number): string => Array<string>(count).fill("planet").join(" ");
  const script = {
    hook: line(4),
    beats: [line(26), line(26), line(26)],
    payoff: line(4),
    cta: line(4),
    language: "English",
    wordCount: 90,
  };
  const request = planningFixture();
  request.brief.targetDurationSeconds = 31;
  expect(validatePlanningScript(script, request)).toEqual(script);
  request.brief.targetDurationSeconds = 30;
  const generate = vi.fn();
  await expect(
    new DirectorService({ generate }, prompts).direct(context, request, script),
  ).rejects.toThrow("readable caption duration");
  expect(generate).not.toHaveBeenCalled();
});
