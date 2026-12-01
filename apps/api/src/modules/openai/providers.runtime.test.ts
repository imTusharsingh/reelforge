import { runsFixture } from "../runs/runs.fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StoragePort } from "../asset/storage/storage.port.js";
import { randomBytes } from "node:crypto";
import type { Database } from "../identity/identity.types.js";
import { TokenVault } from "../social-accounts/token-vault.js";
import { ProviderKeys } from "./provider-keys.js";
import type { ProviderVideoHealth } from "./provider-video-health.js";
import { ProviderArtifacts } from "./provider-artifacts.js";
import { ProviderLedger } from "./provider-ledger.js";
import { ProvidersRuntime } from "./providers.runtime.js";
import { fixtureRuntime } from "./providers.runtime.fixture.js";
import { shot, artifact } from "./provider.fixture.js";
import {
  GrokVideo,
  OmniVideo,
  ProviderFailure,
  type VideoRoutingState,
} from "@reelforge/ai-providers";
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
describe("registered provider runtime", () => {
  it("constructs all configured ports offline and wraps dispatch with ledger and limiter", async () => {
    for (const name of ["VIDEO", "IMAGE", "TEXT", "TTS", "MUSIC"])
      vi.stubEnv(`GEMINI_${name}_MODEL`, name.toLowerCase());
    vi.stubEnv("XAI_VIDEO_MODEL", "fallback");
    const keys = {
      resolve: vi
        .fn()
        .mockImplementation(async (_context, vendor: string) =>
          vendor === "gemini" ? "AIza" + "aB1".repeat(12) : "xai-" + "bC2".repeat(12),
        ),
    };
    const ledger = {
      assertReplaySafe: vi.fn().mockResolvedValue(undefined),
      submit: vi
        .fn<ProviderLedger["submit"]>()
        .mockImplementation(async (_port, _spec, _correlation, _channel, _key, route) => {
          await route?.authorize?.();
          return { providerJobId: "job" };
        }),
      finish: vi.fn().mockResolvedValue(undefined),
    };
    const record = vi.fn().mockResolvedValue(undefined);
    const runtime = new ProvidersRuntime(
      keys as unknown as ProviderKeys,
      ledger as unknown as ProviderLedger,
      { state: vi.fn().mockResolvedValue(new Map()), record } as unknown as ProviderVideoHealth,
      {} as StoragePort,
    );
    const context = { workspaceId: shot.workspaceId, userId: "owner", role: "OWNER" as const };
    const refs = { resolve: vi.fn().mockResolvedValue([]) };
    const fetcher = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("live forbidden"));
    const ports = await runtime.ports(context, refs);
    expect(Object.keys(ports)).toEqual([
      "assertKey",
      "omni",
      "grok",
      "image",
      "text",
      "tts",
      "music",
    ]);
    expect(fetcher).not.toHaveBeenCalled();
    const allow = vi.fn().mockResolvedValue(undefined);
    const rewrite = vi.fn(async (spec: typeof shot) => spec);
    const router = await runtime.router(context, null, refs, rewrite, allow);
    const job = await router.submit(shot, "run:shot:1", ["gemini", "xai"]);
    expect(job.providerJobId).toBe("job");
    expect(record).toHaveBeenCalledWith(context.workspaceId, "gemini", "ACCEPTED");
    expect(ledger.submit).toHaveBeenCalledWith(
      expect.anything(),
      shot,
      expect.stringMatching(/^[0-9a-f-]{36}$/),
      null,
      "run:shot:1:gemini",
      expect.any(Object),
    );
    await expect(
      router.submit({ ...shot, workspaceId: "other" }, "other", ["gemini", "xai"]),
    ).rejects.toThrow("Cross-workspace");
    for (const failure of [
      new ProviderFailure("OUTAGE", true),
      new ProviderFailure("REFUSAL", false, 0, { status: 403, code: "PERMISSION_DENIED" }),
    ]) {
      const key = `run:shot:${failure.kind}`;
      ledger.submit.mockClear().mockRejectedValueOnce(failure);
      await expect(router.submit(shot, key, ["gemini", "xai"])).rejects.toBe(failure);
      expect(ledger.submit).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        shot,
        expect.any(String),
        null,
        `${key}:gemini`,
        expect.any(Object),
      );
      expect(allow).not.toHaveBeenCalled();
      expect(rewrite).not.toHaveBeenCalled();
    }
    ledger.submit.mockClear().mockRejectedValueOnce(new ProviderFailure("OUTAGE", false));
    const fallback = await router.submit(shot, "run:shot:2", ["gemini", "xai"]);
    expect(fallback).toMatchObject({ providerId: "xai", providerJobId: "job" });
    expect(allow).toHaveBeenCalledOnce();
    expect(allow).toHaveBeenCalledWith("xai", ports.grok.estimate(shot));
    expect(ledger.submit).toHaveBeenCalledTimes(2);
    expect(ledger.submit).toHaveBeenLastCalledWith(
      expect.anything(),
      shot,
      expect.any(String),
      null,
      "run:shot:2:xai",
      expect.any(Object),
    );
    vi.spyOn(ports.omni, "fetch").mockResolvedValue(artifact);
    await runtime.reconcile(context.workspaceId, "run:shot:1:gemini", ports.omni, "job");
    expect(ledger.finish).toHaveBeenCalledWith(
      context.workspaceId,
      expect.any(String),
      ports.omni,
      artifact,
      "job",
    );
    keys.resolve.mockResolvedValue("placeholder");
    ledger.submit.mockClear();
    const invalid = await runtime.router(context, null, refs, async (spec) => spec, allow);
    await expect(invalid.submit(shot, "run:shot:3", ["gemini", "xai"])).rejects.toMatchObject({
      kind: "INVALID_KEY",
      dispatched: false,
    });
    expect(ledger.submit).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });
});

it("never dispatches video from a server key without a workspace credential", async () => {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("REELFORGE_ALLOW_LOCAL_AI_KEYS", "true");
  vi.stubEnv("GEMINI_API_KEY", "AIza" + "aB1".repeat(12));
  vi.stubEnv("XAI_API_KEY", "xai-" + "cD3".repeat(12));
  for (const name of ["VIDEO", "IMAGE", "TEXT", "TTS", "MUSIC"])
    vi.stubEnv(`GEMINI_${name}_MODEL`, name.toLowerCase());
  vi.stubEnv("XAI_VIDEO_MODEL", "fallback");
  const keys = new ProviderKeys(
    { providerKey: { findUnique: vi.fn().mockResolvedValue(null) } } as unknown as Database,
    new TokenVault(randomBytes(32).toString("base64url")),
  );
  const submit = vi.fn();
  const runtime = new ProvidersRuntime(
    keys,
    { submit, assertReplaySafe: vi.fn().mockResolvedValue(undefined) } as unknown as ProviderLedger,
    {
      state: vi.fn().mockResolvedValue(new Map()),
      record: vi.fn(),
    } as unknown as ProviderVideoHealth,
    {} as StoragePort,
  );
  const context = { workspaceId: shot.workspaceId, userId: "owner", role: "OWNER" as const };
  const fetcher = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("live dispatch forbidden"));
  const refs = { resolve: async (): Promise<[]> => [] };
  const ports = await runtime.ports(context, refs);
  for (const vendor of ["gemini", "xai"] as const)
    expect(() => ports.assertKey(vendor)).toThrow(
      expect.objectContaining({ kind: "NOT_CONFIGURED" }),
    );
  const router = await runtime.router(context, null, refs, async (spec) => spec, vi.fn());
  await expect(router.submit(shot, "no-key", ["gemini", "xai"])).rejects.toThrow();
  expect(submit).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});

describe.skipIf(!process.env.DATABASE_URL)("durable video router admission", () => {
  const fixture = runsFixture();
  it("retains the 23-cent bill in the real routed ledger after a failed download and a lower replay", async () => {
    vi.stubEnv("RUN_ARTIFACT_SIGNING_KEY", randomBytes(32).toString("base64url"));
    const t = await fixture.tenant();
    const { workspaceId, channelId } = t.run;
    const keys = new ProviderKeys(t.db, new TokenVault(randomBytes(32).toString("base64url")));
    const originalKey = "AIza" + "mR4".repeat(12);
    await keys.write(t.context, "gemini", { key: originalKey });
    const pins = await t.db.$transaction((tx) => keys.pinGenerationKeys(t.context, tx));
    const runtime = fixtureRuntime(t, new Map(), keys);
    const refs = { resolve: async (): Promise<[]> => [] };
    const mediaUrl = "https://storage.googleapis.com/fixture/clip.mp4";
    const completion = (seconds: number): Response =>
      Response.json({
        id: "routed-job",
        status: "completed",
        usage: { billed_seconds: seconds },
        steps: [
          {
            type: "model_output",
            content: [{ type: "video", mime_type: "video/mp4", uri: mediaUrl }],
          },
        ],
      });
    const consumed = async (): Promise<number | undefined> =>
      (await t.usage.listBudgets(t.context))[0]?.periods[0]?.consumedMinor;
    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ id: "routed-job", status: "queued" }))
      .mockResolvedValueOnce(completion(3.3))
      .mockImplementationOnce(async (url) => {
        expect(String(url)).toBe(mediaUrl);
        expect(await consumed()).toBe(23);
        return new Response("{}", { status: 503 });
      })
      .mockResolvedValueOnce(completion(0.5))
      .mockResolvedValueOnce(new Response("fixture MP4 bytes"))
      .mockRejectedValue(new Error("unexpected offline request"));
    const save = vi.spyOn(ProviderArtifacts.prototype, "save").mockResolvedValue(artifact);
    const router = await runtime.router(
      t.context,
      channelId,
      refs,
      async (spec) => spec,
      async () => undefined,
    );
    const job = await router.submit({ ...shot, workspaceId }, "reconcile-bill", ["gemini"]);
    // Simulate a restarted worker with different server configuration. Collection must still
    // use the saved workspace account, while a workspace with no key cannot start anything.
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("GEMINI_API_KEY", "AIza" + "tF6".repeat(12));
    const { context: noKey } = await fixture.tenant();
    const otherPorts = await runtime.ports(noKey, refs);
    expect(() => otherPorts.assertKey("gemini")).toThrow(
      expect.objectContaining({ kind: "NOT_CONFIGURED" }),
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    await keys.write(t.context, "gemini", { key: "AIza" + "bC2".repeat(12) });
    const { omni } = await fixtureRuntime(t, new Map(), keys).ports(t.context, refs, pins);
    const where = { workspaceId, providerId: "gemini" };
    await expect(
      runtime.reconcile(workspaceId, job.idemKey, omni, job.providerJobId),
    ).rejects.toMatchObject({ kind: "OUTAGE", http: { status: 503 } });
    const booked = await t.db.providerRequest.findFirstOrThrow({ where });
    expect(booked.actualCost?.toString()).toBe("0.229364");
    expect(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get("x-goog-api-key")).toBe(
      originalKey,
    );
    expect(booked).toMatchObject({
      usage: { seconds: 3.3 },
      responseMetadata: { providerJobId: "routed-job" },
    });
    expect(booked.responseMetadata).not.toHaveProperty("objectKey");
    expect(await consumed()).toBe(23);
    expect(save).not.toHaveBeenCalled();
    await runtime.reconcile(workspaceId, job.idemKey, omni, job.providerJobId);
    expect(await t.db.providerRequest.findMany({ where })).toMatchObject([
      {
        id: booked.id,
        actualCost: booked.actualCost,
        usage: { seconds: 3.3 },
        responseMetadata: { providerJobId: "routed-job", objectKey: artifact.objectKey },
      },
    ]);
    expect(
      await t.db.usageReservation.findFirstOrThrow({
        where: { workspaceId, correlationId: booked.correlationId },
      }),
    ).toMatchObject({ status: "COMMITTED", committedMinor: 23n });
    expect(await consumed()).toBe(23);
    expect(
      (await t.usage.usageSummary(t.context, { channelId })).totals.currencies[0],
    ).toMatchObject({
      totalMinor: 23,
    });
    expect(
      fetcher.mock.calls.map(([url, options]) => [new URL(String(url)).pathname, options?.method]),
    ).toEqual([
      ["/v1beta/interactions", "POST"],
      ["/v1beta/interactions/routed-job", "GET"],
      ["/fixture/clip.mp4", "GET"],
      ["/v1beta/interactions/routed-job", "GET"],
      ["/fixture/clip.mp4", "GET"],
    ]);
    expect(save).toHaveBeenCalledOnce();
  });
  it("blocks same-key replay before xAI authorization with an open circuit and after restart", async () => {
    const t = await fixture.tenant();
    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("{}", { status: 503 }));
    const spec = { ...shot, workspaceId: t.context.workspaceId };
    const allow = vi.fn().mockResolvedValue(undefined);
    const build = (state: VideoRoutingState): ReturnType<ProvidersRuntime["router"]> =>
      fixtureRuntime(t, state).router(
        t.context,
        t.run.channelId,
        { resolve: async () => [] },
        async (value) => value,
        allow,
      );
    const channelRoute = ["gemini", "xai"];
    const router = await build(new Map());
    for (const key of ["logical", "other-1", "other-2"])
      await expect(router.submit(spec, key, channelRoute)).rejects.toMatchObject({
        kind: "OUTAGE",
        dispatched: true,
      });
    expect(router.matrix().find((item) => item.providerId === "gemini")?.health).toBe(
      "UNAVAILABLE",
    );
    await expect(router.submit(spec, "logical", channelRoute)).rejects.toThrow(
      "reconcile before replay",
    );
    const restarted = await build(new Map());
    await expect(restarted.submit(spec, "logical", channelRoute)).rejects.toThrow(
      "reconcile before replay",
    );
    expect(allow).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(
      await t.db.providerRequest.count({
        where: {
          workspaceId: t.context.workspaceId,
          errorCode: "UNCERTAIN",
          providerId: "gemini",
          actualCost: null,
        },
      }),
    ).toBe(3);
    expect(
      await t.db.providerRequest.count({
        where: { workspaceId: t.context.workspaceId, providerId: "xai" },
      }),
    ).toBe(0);
    vi.spyOn(OmniVideo.prototype, "submit").mockRejectedValueOnce(
      new ProviderFailure("OUTAGE", false),
    );
    const fallback = vi
      .spyOn(GrokVideo.prototype, "submit")
      .mockResolvedValueOnce({ providerJobId: "xai-fixture-job" });
    await expect(restarted.submit(spec, "safe-fallback", channelRoute)).resolves.toMatchObject({
      providerId: "xai",
      providerJobId: "xai-fixture-job",
    });
    expect(allow).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledOnce();
    expect(
      await t.db.providerRequest.count({
        where: {
          workspaceId: t.context.workspaceId,
          providerId: "gemini",
          errorCode: "NOT_DISPATCHED",
        },
      }),
    ).toBe(1);
    const primary = vi.mocked(OmniVideo.prototype.submit);
    primary
      .mockClear()
      .mockRejectedValueOnce(new ProviderFailure("REFUSAL", true))
      .mockResolvedValueOnce({ providerJobId: "rewritten-job" });
    await expect(
      restarted.submit(spec, "refused-then-rewritten", channelRoute),
    ).resolves.toMatchObject({
      providerId: "gemini",
      providerJobId: "rewritten-job",
      rewrites: 1,
    });
    await expect(restarted.submit(spec, "refused-then-rewritten", channelRoute)).rejects.toThrow(
      "reconcile before replay",
    );
    expect(primary).toHaveBeenCalledTimes(2);
    expect(fallback).toHaveBeenCalledOnce();
  });
});
