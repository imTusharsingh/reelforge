import { randomBytes } from "node:crypto";
import { defaultProviderModels, type TextSpec } from "@reelforge/ai-providers";
import { ProviderKeys } from "../../openai/provider-keys.js";
import { ProvidersRuntime } from "../../openai/providers.runtime.js";
import { WorkspaceModels } from "../../openai/workspace-models.js";
import type { DiscoveryText } from "./text-calls.js";
import { TokenVault } from "../../social-accounts/token-vault.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscoveryService, discoverySlot } from "./service.js";
import { DiscoveryScout } from "./scout.js";
import { initialLearning } from "./scoring.js";
import { briefFixture, candidateFixture, context, channelId, now } from "./discovery.fixture.js";

function fixture(scoutOverride?: DiscoveryScout): {
  service: DiscoveryService;
  store: Record<string, ReturnType<typeof vi.fn>>;
  scout: { discover: ReturnType<typeof vi.fn> };
  db: {
    usageBudget: { findMany: ReturnType<typeof vi.fn> };
    channel: { findMany: ReturnType<typeof vi.fn> };
    workspaceMembership: { findFirst: ReturnType<typeof vi.fn> };
  };
} {
  vi.stubEnv("DISCOVERY_ENABLED", "true");
  vi.stubEnv("DISCOVERY_TEXT_ESTIMATE_USD", "0.17");
  const brief = briefFixture();
  const store = {
    brief: vi.fn().mockResolvedValue(brief),
    claim: vi.fn().mockResolvedValue(true),
    learn: vi.fn().mockResolvedValue(initialLearning(brief)),
    history: vi.fn().mockResolvedValue([]),
    finish: vi.fn().mockResolvedValue(undefined),
    failure: vi.fn().mockResolvedValue(undefined),
  };
  const scout = {
    prepareText: vi.fn().mockResolvedValue({ port: {}, model: "selected-workspace-model" }),
    discover: vi
      .fn()
      .mockResolvedValue([candidateFixture(), candidateFixture("What makes stars shine")]),
  };
  const analytics = {
    samples: vi.fn().mockResolvedValue([]),
    sources: vi.fn().mockReturnValue([]),
  };
  const db = {
    usageBudget: { findMany: vi.fn().mockResolvedValue([{ currency: "USD" }]) },
    channel: {
      findMany: vi.fn().mockResolvedValue([{ id: channelId, workspaceId: context.workspaceId }]),
    },
    workspaceMembership: { findFirst: vi.fn().mockResolvedValue(context) },
  };
  return {
    service: new DiscoveryService(
      db as never,
      store as never,
      scoutOverride ?? (scout as never),
      analytics as never,
    ),
    store,
    scout,
    db,
  };
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
describe("V10 autonomous scheduled discovery", () => {
  it("scheduled tick produces ranked sourced ideas from a versioned Brief without user input", async () => {
    const { service, store, scout } = fixture();
    await service.scheduledTick(now);
    expect(scout.discover).toHaveBeenCalledOnce();
    const ideas = store.finish!.mock.calls[0]![3] as Array<{
      score: number;
      sources: unknown[];
      id: string;
    }>;
    expect(ideas).toHaveLength(2);
    expect(ideas[0]!.score).toBeGreaterThan(0);
    expect(ideas[0]!.sources).toHaveLength(1);
    expect(store.finish).toHaveBeenCalledWith(
      context,
      briefFixture(),
      "2026-11-16",
      ideas,
      now,
      "selected-workspace-model",
    );
  });
  it("dedupes schedule claims and topics inside cooldown before persistence", async () => {
    const { service, store, scout } = fixture();
    store.claim!.mockResolvedValueOnce(false);
    expect(await service.tick(context, channelId, now)).toEqual([]);
    expect(scout.discover).not.toHaveBeenCalled();
    store.history!.mockResolvedValue([{ topic: candidateFixture().topic, createdAt: now }]);
    const ranked = await service.tick(context, channelId, now);
    expect(ranked.map((row) => row.topic)).toEqual(["What makes stars shine"]);
  });
  it("audits failures, avoids replaying paid calls, and isolates failed channels", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { service, store, scout, db } = fixture();
    scout.discover.mockRejectedValue(new Error("provider down"));
    await expect(service.tick(context, channelId, now)).rejects.toThrow("provider down");
    expect(store.failure).toHaveBeenCalledWith(context, channelId, "2026-11-16");
    await service.scheduledTick(now);
    db.workspaceMembership.findFirst.mockResolvedValue(null);
    const calls = scout.discover.mock.calls.length;
    await service.scheduledTick(now);
    expect(scout.discover).toHaveBeenCalledTimes(calls);
  });
  it("skips disabled schedules and leaves unconfigured days and quota available", async () => {
    const { service, db, store, scout } = fixture();
    vi.stubEnv("DISCOVERY_ENABLED", "false");
    await service.scheduledTick(now);
    expect(db.channel.findMany).not.toHaveBeenCalled();
    vi.stubEnv("DISCOVERY_ENABLED", "true");
    vi.stubEnv("DISCOVERY_TEXT_ESTIMATE_USD", "");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await service.scheduledTick(now);
    expect(log).toHaveBeenCalled();
    await expect(service.tick(context, channelId)).rejects.toThrow("DISCOVERY_TEXT_ESTIMATE_USD");
    expect(store.claim).not.toHaveBeenCalled();
    expect(scout.discover).not.toHaveBeenCalled();
  });
  it("does not claim the day, call YouTube or reserve grounding until the budget admits USD", async () => {
    const ports = vi
      .fn()
      .mockResolvedValue({ text: {}, textModel: "workspace-text", assertKey: vi.fn() });
    const sources = vi.fn().mockResolvedValue([]);
    const reserve = vi.fn().mockResolvedValue(true);
    const complete = vi.fn().mockResolvedValue([candidateFixture()]);
    const scout = new DiscoveryScout(
      { ports } as never,
      { reserve } as never,
      { sources } as never,
      { complete } as never,
    );
    const { service, db, store } = fixture(scout);
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.usageBudget.findMany.mockResolvedValueOnce([{ currency: "USD" }, { currency: "EUR" }]);
    await service.scheduledTick(now);
    expect(db.usageBudget.findMany).toHaveBeenCalledWith({
      where: { workspaceId: context.workspaceId, scopeKey: { in: ["WORKSPACE", channelId] } },
      select: { currency: true },
    });
    for (const blocked of [store.claim, store.failure, ports, sources, reserve, complete]) {
      expect(blocked).not.toHaveBeenCalled();
    }
    await service.scheduledTick(now);
    expect(store.claim).toHaveBeenCalledExactlyOnceWith(context, channelId, "2026-11-16", now);
    expect(sources).toHaveBeenCalledOnce();
    expect(reserve).toHaveBeenCalledExactlyOnceWith(context.workspaceId, "grounding", now);
    expect(complete).toHaveBeenCalledOnce();
    expect(store.finish).toHaveBeenCalledOnce();
  });
  it("waits for a workspace key and pins the selected text model across the entire scan", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("GEMINI_API_KEY", "AIza" + "aB1".repeat(12));
    vi.stubEnv("GEMINI_TEXT_MODEL", "unused-env-model");
    const selected = "workspace-selected-text-model";
    const models = new WorkspaceModels({} as never);
    const resolve = vi.spyOn(models, "resolve").mockResolvedValue({
      ...defaultProviderModels,
      text: selected,
    });
    const findUnique = vi.fn().mockResolvedValue(null);
    const upsert = vi.fn().mockResolvedValue({});
    const keys = new ProviderKeys(
      { providerKey: { findUnique, upsert } } as never,
      new TokenVault(randomBytes(32).toString("base64url")),
    );
    const runtime = new ProvidersRuntime(keys, {} as never, {} as never, {} as never, models);
    const sources = vi.fn().mockResolvedValue([]);
    const reserve = vi.fn().mockResolvedValue(true);
    const complete = vi.fn(
      async (_context, _channel, text: DiscoveryText, spec: TextSpec<unknown>, key: string) =>
        (await text.port.complete(spec, key)).output,
    );
    const scout = new DiscoveryScout(
      runtime,
      { reserve } as never,
      { sources } as never,
      { complete } as never,
    );
    const { service, store } = fixture(scout);
    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({
          id: "sample-discovery-result",
          status: "completed",
          steps: [
            {
              type: "model_output",
              content: [{ type: "text", text: JSON.stringify([candidateFixture()]) }],
            },
          ],
        }),
      )
      .mockRejectedValue(new Error("Unexpected provider request"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await service.scheduledTick(now);
    for (const blocked of [store.claim, store.failure, sources, reserve, complete, fetcher])
      expect(blocked).not.toHaveBeenCalled();

    const workspaceKey = "AIza" + "mR4".repeat(12);
    await keys.write(context, "gemini", { key: workspaceKey });
    findUnique.mockImplementation(async ({ where }) =>
      where.workspaceId_providerId.providerId === "gemini"
        ? upsert.mock.calls[0]![0].create
        : { keyVersion: "unreadable" },
    );
    store.learn!.mockImplementationOnce(() => {
      resolve.mockResolvedValue({ ...defaultProviderModels, text: "changed-during-scan" });
      return initialLearning(briefFixture());
    });
    await service.scheduledTick(now);
    expect(store.claim).toHaveBeenCalledExactlyOnceWith(context, channelId, "2026-11-16", now);
    expect(reserve).toHaveBeenCalledExactlyOnceWith(context.workspaceId, "grounding", now);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("x-goog-api-key")).toBe(
      workspaceKey,
    );
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toMatchObject({ model: selected });
    expect(complete.mock.calls[0]?.[2].model).toBe(selected);
    expect(store.finish!.mock.calls[0]?.[5]).toBe(selected);
    expect(resolve.mock.calls).toEqual([[context], [context]]); // One selection for each tick.
  });
  it("uses the Brief timezone at day boundaries", () => {
    expect(discoverySlot(new Date("2026-11-16T20:00:00Z"), "Asia/Kolkata")).toBe("2026-11-17");
  });
});
