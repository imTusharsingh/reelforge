import { describe, expect, it, vi } from "vitest";
import type { PlanningScript, ShotSpec } from "@reelforge/contracts";
import {
  context,
  planningFixture,
  scriptFixture,
  shotsFixture,
} from "../script/planning.fixture.js";
import type { Run, Step } from "../runs/runs.types.js";
import type { MediaAccess } from "../scene-media/media-access.js";
import type { MediaAccounts } from "../scene-media/media-accounts.js";
import type { MediaPorts } from "../scene-media/media-ports.js";
import type { CriticEvidence } from "./critic-evidence.js";
import { narrationPacingFailure } from "../composition/narration-timing.js";
import { CriticPipeline } from "./critic.pipeline.js";
import type { TextSpec } from "@reelforge/ai-providers";
import { RunCritic } from "./run-critic.js";

function fixture(
  budget: unknown = {
    hardCapMinor: 800,
    baseEstimateMinor: 600,
    reshootReserveMinor: 200,
    spentMinor: 100,
    reservedMinor: 0,
  },
  hasRights = true,
  real = false,
  badClip = false,
  noRefs = false,
  pacingFailure?: string,
  acceptedReview?: unknown,
): {
  service: RunCritic;
  script: PlanningScript;
  shot: ShotSpec;
  review: ReturnType<typeof vi.fn>;
  load: ReturnType<typeof vi.fn>;
  native: ReturnType<typeof vi.fn>;
  settle: ReturnType<typeof vi.fn>;
} {
  const ref = {
    assetId: "a",
    assetVersion: 1,
    checksumSha256: "checksum",
    rights: { license: "license", rightsHolder: "holder", attestedAt: "2026-01-01T00:00:00Z" },
  };
  const asset = {
    id: "a",
    version: 1,
    checksumSha256: "checksum",
    status: "PUBLISHED",
    licenseType: "license",
    licenseTerms: "terms",
    rightsHolder: "holder",
    rightsAttestedAt: new Date(),
  };
  const db = {
    budgetEnvelope: {
      findFirst: async (): Promise<unknown> => budget,
      findFirstOrThrow: async (): Promise<unknown> => budget,
    },
    videoRun: { findMany: async (): Promise<never[]> => [] },
    videoRunStep: {
      findFirst: async (): Promise<null> => null,
      findMany: async (): Promise<unknown[]> => (acceptedReview ? [acceptedReview] : []),
      updateMany: async (): Promise<void> => undefined,
    },
  };
  const access = {
    boundary: { check: async (): Promise<void> => undefined },
    runs: {
      store: {
        scoped: () => db,
        db: {
          asset: { findMany: async (): Promise<(typeof asset)[]> => (hasRights ? [asset] : []) },
        },
      },
    },
    modules: { get: () => ({ resolve: async (): Promise<(typeof ref)[]> => [ref] }) },
  } as unknown as MediaAccess;
  const script = scriptFixture();
  const shot = shotsFixture(request)[0]!;
  shot.references = noRefs ? [] : [{ referenceAssetId: "a", version: 1 }];
  const load = vi.fn(async () => ({
    final: Buffer.from("real fixture"),
    ...(pacingFailure && { pacingFailure }),
    clips: [
      {
        id: "0",
        probe: {
          durationSeconds: 6,
          width: 720,
          height: 1280,
          hasBlackFrames: badClip,
          hasFrozenFrames: false,
          captionDriftMs: 0,
        },
        hookText: "hook",
        narrativeText: "trees",
        visualDescription: "trees",
        captionText: "trees",
      },
    ],
    plan: { script, manifest: { shots: [shot] } },
  }));
  const review = vi.fn(async () => ({
    criticPassed: true,
    noveltyScore: 10,
    packaging: { title: "Topic" },
    details: {
      score: 8,
      rubric: { policy: 8, briefFit: 8, captionSync: 8 },
      hardGates: [{ passed: true }],
    },
  }));
  const native = vi.fn(async <T>(spec: TextSpec<T>) => ({
    output: spec.parse({
      hook: 8,
      coherence: 8,
      artifacts: 8,
      captionSync: 8,
      briefFit: 8,
      policy: 8,
    }),
    providerJobId: "job",
    usage: {},
  }));
  const dispatchTextAttempt: MediaAccounts["dispatchTextAttempt"] = (_context, _step, call) =>
    call(async () => undefined);
  const settle = vi.fn(async () => undefined);
  const accounts = {
    begin: async () => ({ id: "paid", idempotencyKey: "idem" }),
    dispatchTextAttempt,
    complete: settle,
    recoverUndispatched: async () => false,
  } as unknown as MediaAccounts;
  const ports = {
    forRun: async () => ({ text: { completePaid: native } }),
  } as unknown as MediaPorts;
  return {
    service: new RunCritic(
      access,
      accounts,
      ports,
      { load } as unknown as CriticEvidence,
      real ? new CriticPipeline() : ({ reviewRun: review } as unknown as CriticPipeline),
    ),
    script,
    shot,
    review,
    load,
    native,
    settle,
  };
}
const request = planningFixture();
const run = {
  id: request.runId,
  workspaceId: context.workspaceId,
  channelId: request.brief.channelId,
  channelBriefId: request.brief.id,
  channelBriefVersion: request.brief.version,
  correlationId: "correlation",
} as Run;
const brief = request.brief;
const step = { attempt: 1 } as Step;
describe("V6 worker critic", () => {
  it("passes assembled video and measured clips to review when a shot excludes celebrities", async () => {
    const t = fixture();
    t.shot.negativePrompt = "celebrities";
    await expect(t.service.execute(context, run, brief, step)).resolves.toMatchObject({
      criticPassed: true,
      report: { recommendation: "APPROVE" },
    });
    expect(t.review).toHaveBeenCalledWith(
      expect.objectContaining({
        critic: expect.objectContaining({
          media: [
            {
              type: "video",
              mime_type: "video/mp4",
              data: Buffer.from("real fixture").toString("base64"),
            },
          ],
        }),
      }),
      expect.objectContaining({ run, context, attempt: 1 }),
    );
  });
  it("rejects celebrities in the motion prompt before review", async () => {
    const t = fixture();
    t.shot.motionPrompt = "celebrities";
    await expect(t.service.execute(context, run, brief, step)).rejects.toThrow(
      "Real people and brands are prohibited",
    );
    expect(t.review).not.toHaveBeenCalled();
  });
  it("screens the script even when a shot excludes celebrities", async () => {
    const t = fixture();
    t.shot.negativePrompt = "celebrities";
    t.script.hook = "celebrities";
    await expect(t.service.execute(context, run, brief, step)).rejects.toThrow(
      "Real people and brands are prohibited",
    );
    expect(t.review).not.toHaveBeenCalled();
  });
  it("fails before loading media or calling the provider when budget is missing", async () => {
    const t = fixture(null);
    await expect(t.service.execute(context, run, brief, step)).rejects.toThrow("budget envelope");
    expect(t.load).not.toHaveBeenCalled();
    expect(t.review).not.toHaveBeenCalled();
  });
  it("does not call the provider without verified reference rights", async () => {
    const t = fixture(undefined, false);
    await expect(t.service.execute(context, run, brief, step)).rejects.toThrow("rights evidence");
    expect(t.review).not.toHaveBeenCalled();
  });
  it("allows a plan with no reference assets", async () => {
    const t = fixture(undefined, true, false, false, true);
    await expect(t.service.execute(context, run, brief, step)).resolves.toMatchObject({
      criticPassed: true,
    });
    expect(t.review).toHaveBeenCalledOnce();
  });
  it("runs the real V6 pipeline with a fake V2 provider", async () => {
    vi.stubEnv("GEMINI_TEXT_MODEL", "fixture");
    try {
      const t = fixture(undefined, true, true);
      await expect(t.service.execute(context, run, brief, step)).resolves.toMatchObject({
        criticPassed: true,
        report: { recommendation: "APPROVE" },
      });
      expect(t.native).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("records a targeted reshoot without paying for a review of a failed clip", async () => {
    const t = fixture(undefined, true, true, true);
    await expect(t.service.execute(context, run, brief, step)).resolves.toMatchObject({
      criticPassed: false,
      report: { recommendation: "REJECT", summary: "Local review failed: Shot 0: black frames" },
      redo: { shots: ["0"] },
    });
    expect(t.native).not.toHaveBeenCalled();
  });
  it("rejects the 20.6s narration fixture without a new review and settles an admitted one", async () => {
    const pacing = narrationPacingFailure("explainer", 30, [
      { text: "facts", start: 20, end: 20.6 },
    ]);
    const accepted = {
      id: "in-flight",
      state: "RUNNING",
      providerJobId: "job",
      output: {
        output: { hook: 8, coherence: 8, artifacts: 8, captionSync: 8, briefFit: 8, policy: 8 },
        providerJobId: "job",
        usage: {},
      },
    };
    const t = fixture(undefined, true, true, false, false, pacing, accepted);
    await expect(t.service.execute(context, run, brief, step)).resolves.toMatchObject({
      criticPassed: false,
      report: { recommendation: "REJECT", summary: expect.stringContaining("20.6s") },
      details: { rubric: null, score: null },
      redo: { shots: [] },
    });
    expect(t.settle).toHaveBeenCalledExactlyOnceWith(context, accepted, accepted.output);
    expect(t.native).not.toHaveBeenCalled();
  });
});
