import { providerKeyIssue } from "../../../../packages/ai-providers/src/v2/config";
import { defaultBrief } from "../../../../packages/contracts/src/channel-brief";
import type {
  ChannelBrief,
  ProviderCapability,
} from "../../../../packages/contracts/src/foundations";
import type { KeyStatus } from "./client";
import type { WorkspaceModels } from "./provider-models";
export const workspaceId = "11111111-1111-4111-8111-111111111111";
export const geminiFixtureKey = "AIza" + "aB1".repeat(12);
export const xaiFixtureKey = "xai-" + "bC2".repeat(12);
export const channelId = "22222222-2222-4222-8222-222222222222";
export const brief: ChannelBrief = {
  ...defaultBrief({
    niche: "Science",
    audience: "Adults",
    language: "English",
    voiceId: "Kore",
    cadence: { shortsPerDay: 1, localTime: "18:00", timezone: "UTC" },
  }),
  id: "33333333-3333-4333-8333-333333333333",
  workspaceId,
  channelId,
  version: 1,
  schemaVersion: "1.0",
};
export const capability: ProviderCapability = {
  id: "44444444-4444-4444-8444-444444444444",
  workspaceId,
  schemaVersion: "1.0",
  providerId: "gemini",
  modelId: "gemini-omni-1.2-flash",
  kind: "VIDEO",
  aspects: ["9:16"],
  maxReferenceImages: 6,
  firstLastFrame: true,
  minExtensionSeconds: 3,
  maxExtensionPerTurnSeconds: 10,
  maxExtensionSeconds: 30,
  nativeAudio: true,
  health: "NOT_CONFIGURED",
  pricePerSecond: { "360p": 23000, "720p": 69504, "1080p": 104000 },
  enabled: true,
  supportsReferenceImages: true,
  supportsAudio: true,
  asynchronous: true,
  polling: true,
  minDurationSeconds: 3,
  maxDurationSeconds: 15,
  resolutions: [{ width: 720, height: 1280 }],
  frameRates: [24],
  regions: [],
  cost: { currency: "USD", unit: "second", estimateMinor: null },
};
const fixtureDefaults = {
  video: "fixture-video",
  image: "fixture-image",
  text: "fixture-text",
  tts: "fixture-narration",
  music: "fixture-music",
  xaiVideo: "fixture-fallback",
};
export const fixtureModels: WorkspaceModels = {
  selected: fixtureDefaults,
  defaults: fixtureDefaults,
  options: {
    video: [fixtureDefaults.video, "fixture-video-alternate"],
    image: [fixtureDefaults.image],
    text: [fixtureDefaults.text],
    tts: [fixtureDefaults.tts],
    music: [fixtureDefaults.music],
    xaiVideo: [fixtureDefaults.xaiVideo],
  },
};

export const runId = "55555555-5555-4555-8555-555555555555";

/** Explicit test-only V2/V3 stub. It retains only the public key status. */
type SetupStub = {
  fetch: typeof fetch;
  calls: { path: string; method: string }[];
  versions: ChannelBrief[];
  keys: KeyStatus;
  failRun: boolean;
  fail: boolean;
  approved: number;
};
function readProviderKey(body: RequestInit["body"]): string | undefined {
  if (typeof body !== "string") return undefined;
  try {
    const input: unknown = JSON.parse(body);
    if (typeof input !== "object" || input === null || !("key" in input)) return undefined;
    const { key } = input;
    if (Object.keys(input).length === 1 && typeof key === "string" && key.length <= 4096)
      return key;
  } catch {
    return undefined;
  }
  return undefined;
}

export function setupStub(): SetupStub {
  const state: SetupStub = {
    calls: [] as { path: string; method: string }[],
    versions: [structuredClone(brief)],
    keys: { gemini: false, xai: false },
    failRun: false,
    fail: false,
    approved: 0,
    fetch: (async (): Promise<Response> => new Response()) as typeof fetch,
  };
  state.fetch = async (url, init): Promise<Response> => {
    const path = String(url);
    const method = init?.method ?? "GET";
    state.calls.push({ path, method });
    if (state.fail || (state.failRun && path.endsWith("/runs")))
      return Response.json({ message: "unavailable" }, { status: 503 });
    if (path.endsWith("/auth/me"))
      return Response.json({
        userId: "wizard-user",
        email: "creator@example.test",
        displayName: null,
      });
    if (path.endsWith("/auth/csrf")) return new Response(null, { status: 204 });
    if (path.endsWith("/workspaces"))
      return Response.json(
        method === "POST"
          ? { id: workspaceId, name: "Science" }
          : [{ id: workspaceId, name: "Science", role: "OWNER" }],
      );
    if (path.endsWith("/channels")) return Response.json({ id: channelId, workspaceId });
    if (path.endsWith("/briefs/eligibility"))
      return Response.json({ approvedShorts: state.approved, offerL3: state.approved >= 10 });
    if (path.endsWith("/briefs")) {
      if (method === "POST") {
        const input: object = JSON.parse(String(init?.body));
        const version = state.versions.length + 1;
        const id = `${brief.id.slice(0, -12)}${String(version).padStart(12, "0")}`;
        const next = { ...brief, ...input, version, id };
        state.versions.unshift(next);
        return Response.json(next);
      }
      return Response.json(state.versions);
    }
    if (path.endsWith("/providers/models")) return Response.json(fixtureModels);
    if (path.endsWith("/providers/keys?hints=1")) return Response.json(state.keys);
    if (path.endsWith("/providers/keys")) {
      const { keyLast4: _hints, ...status } = state.keys;
      return Response.json(status);
    }
    if (path.endsWith("/key")) {
      const provider = path.split("/").at(-2);
      if (provider === "gemini" || provider === "xai") {
        if (method !== "PUT" && method !== "DELETE") return new Response(null, { status: 405 });
        const key = method === "PUT" ? readProviderKey(init?.body) : undefined;
        if (method === "PUT" && providerKeyIssue(provider, key))
          return Response.json({ code: "INVALID_KEY" }, { status: 400 });
        state.keys[provider] = method === "PUT";
        const unreadable = state.keys.unreadable?.filter((vendor) => vendor !== provider);
        if (unreadable?.length) state.keys.unreadable = unreadable;
        else delete state.keys.unreadable;
        delete state.keys.keyLast4?.[provider];
        if (key !== undefined && key.length >= 8)
          (state.keys.keyLast4 ??= {})[provider] = key.slice(-4);
        if (state.keys.keyLast4 && Object.keys(state.keys.keyLast4).length === 0)
          delete state.keys.keyLast4;
      }
      return new Response(null, { status: 204 });
    }
    if (path.endsWith("/providers/health")) return Response.json([capability]);
    if (path.endsWith("/runs")) return Response.json({ id: runId }, { status: 202 });
    return Response.json({}, { status: 404 });
  };
  return state;
}
