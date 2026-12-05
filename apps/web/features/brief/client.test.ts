import { afterEach, describe, expect, it, vi } from "vitest";
import { BriefClient, UnsupportedNarrationLanguageError } from "./client";
import {
  brief,
  capability,
  channelId,
  geminiFixtureKey,
  runId,
  setupStub,
  workspaceId,
  xaiFixtureKey,
} from "./setup.fixture";
import { BriefInputSchema } from "../../../../packages/contracts/src/channel-brief";
const input = (): ReturnType<typeof BriefInputSchema.parse> =>
  BriefInputSchema.parse(
    Object.fromEntries(
      Object.entries(brief).filter(
        ([key]) => !["id", "workspaceId", "channelId", "schemaVersion", "version"].includes(key),
      ),
    ),
  );
afterEach(() => vi.unstubAllGlobals());
describe("V7 HTTP ports", () => {
  it("uses V1 contract responses for Briefs, capabilities and queued runs", async () => {
    const stub = setupStub();
    const client = new BriefClient(workspaceId, stub.fetch);
    expect(await client.briefs(channelId)).toEqual([brief]);
    expect((await client.save(channelId, input())).version).toBe(2);
    expect(await client.createChannel("Science")).toBe(channelId);
    expect(await client.capabilities()).toEqual([capability]);
    expect(await client.queue(brief, "once")).toEqual({ id: runId });
    expect(await client.eligibility(channelId)).toBe(false);
    stub.approved = 10;
    expect(await client.eligibility(channelId)).toBe(true);
  });
  it("reads historical inconsistent Briefs and enforces consistency when saving", async () => {
    const legacy = { ...brief, narrationLanguage: "French", formatKey: "story" };
    const current = { ...brief, schemaVersion: "1.1" };
    const client = new BriefClient(workspaceId, async (_url, options) =>
      Response.json(options?.method === "POST" ? current : [current, legacy]),
    );
    expect(await client.briefs(channelId)).toEqual([current, legacy]);
    expect(await client.save(channelId, input())).toEqual(current);
    await expect(
      client.save(channelId, { ...input(), narrationLanguage: legacy.narrationLanguage }),
    ).rejects.toThrow();
  });
  it("binds the browser fetch receiver when using the default transport", async () => {
    vi.stubGlobal("fetch", function (this: unknown): Promise<Response> {
      expect(this).toBe(globalThis);
      return Promise.resolve(Response.json({ gemini: false, xai: false }));
    });
    expect(await new BriefClient(workspaceId).keys()).toEqual({ gemini: false, xai: false });
  });
  it("sends the run idempotency and immutable Brief ID", async () => {
    let sent: RequestInit | undefined;
    const stub = setupStub();
    const client = new BriefClient(workspaceId, async (url, init) => {
      sent = init;
      return stub.fetch(url, init);
    });
    await client.queue(brief, "stable-key");
    expect(JSON.parse(String(sent?.body))).toEqual({
      workspaceId,
      channelBriefId: brief.id,
      idempotencyKey: "stable-key",
    });
  });
  it("returns only key status and never reads a key-write response", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const json = vi.fn(() => {
      throw new Error("must not read key response");
    });
    const fetcher = vi.fn().mockResolvedValue({ ok: true, json });
    const client = new BriefClient(workspaceId, fetcher);
    const entered = geminiFixtureKey;
    await client.saveKey("gemini", entered);
    expect(fetcher.mock.calls.length).toBe(1);
    expect(fetcher.mock.calls[0]?.[1]?.body === JSON.stringify({ key: entered })).toBe(true);
    expect(json.mock.calls.length).toBe(0);
    const blank = " ";
    await expect(client.saveKey("xai", blank)).rejects.toThrow("Enter");
    expect(log.mock.calls.length).toBe(0);
    expect(error.mock.calls.length).toBe(0);
    log.mockRestore();
    error.mockRestore();
    const stub = setupStub();
    const safe = new BriefClient(workspaceId, stub.fetch);
    expect(await safe.keys()).toEqual({ gemini: false, xai: false });
    await safe.saveKey("xai", xaiFixtureKey);
    expect(await safe.keys()).toEqual({
      gemini: false,
      xai: true,
      keyLast4: { xai: xaiFixtureKey.slice(-4) },
    });
    expect(stub.calls.at(-1)?.path).toBe(
      `/api/v1/workspaces/${workspaceId}/providers/keys?hints=1`,
    );
  });
  it("clears only the deleted vendor's hint on a bodyless DELETE", async () => {
    const stub = setupStub();
    stub.keys.gemini = stub.keys.xai = true;
    stub.keys.keyLast4 = { gemini: "a1b2", xai: "c3d4" };
    const client = new BriefClient(workspaceId, stub.fetch);
    const remove = (vendor: string): Promise<Response> =>
      stub.fetch(`/api/v1/workspaces/${workspaceId}/providers/${vendor}/key`, { method: "DELETE" });

    expect((await remove("gemini")).status).toBe(204);
    expect(await client.keys()).toEqual({ gemini: false, xai: true, keyLast4: { xai: "c3d4" } });
    expect((await remove("xai")).status).toBe(204);
    expect(await client.keys()).toEqual({ gemini: false, xai: false });
    stub.keys.unreadable = ["xai"];
    expect((await remove("xai")).status).toBe(204);
    expect(await client.keys()).toEqual({ gemini: false, xai: false });
  });
  it.each([403, 500])("does not propagate secret-bearing error bodies (%s)", async (status) => {
    const entered = "fixture-secret";
    const client = new BriefClient(workspaceId, async () =>
      Response.json({ message: entered }, { status }),
    );
    const failure: unknown = await client
      .saveKey("gemini", entered)
      .catch((cause: unknown) => cause);
    expect(failure instanceof Error && !failure.message.includes(entered)).toBe(true);
  });
  it("surfaces a safe INVALID_KEY message without reading a secret-bearing body text", async () => {
    const client = new BriefClient(workspaceId, async () =>
      Response.json(
        { code: "INVALID_KEY", message: "Enter a valid provider key" },
        { status: 400 },
      ),
    );
    await expect(client.saveKey("gemini", geminiFixtureKey)).rejects.toThrow(
      "Enter a valid provider key",
    );
  });
  it("recognizes only the intended unsupported-language 409 and hides the response body", async () => {
    const rejected = (status: number, code: string): BriefClient =>
      new BriefClient(workspaceId, async () =>
        Response.json({ code, message: "fixture-secret" }, { status }),
      );
    const unsupported = "NARRATION_LANGUAGE_UNSUPPORTED";
    const client = rejected(409, unsupported);
    await expect(client.queue(brief, "once")).rejects.toBeInstanceOf(
      UnsupportedNarrationLanguageError,
    );
    await expect(client.queue(brief, "once")).rejects.not.toThrow("fixture-secret");
    await expect(rejected(400, unsupported).queue(brief, "once")).rejects.not.toBeInstanceOf(
      UnsupportedNarrationLanguageError,
    );
    await expect(
      rejected(409, "IDEMPOTENCY_CONFLICT").queue(brief, "once"),
    ).rejects.not.toBeInstanceOf(UnsupportedNarrationLanguageError);
    await expect(client.save(channelId, input())).rejects.not.toBeInstanceOf(
      UnsupportedNarrationLanguageError,
    );
  });
  it("rejects malformed and cross-workspace responses", async () => {
    const value = (data: unknown): BriefClient =>
      new BriefClient(workspaceId, async () => Response.json(data));
    await expect(value({}).briefs(channelId)).rejects.toThrow("Invalid Brief response");
    await expect(value([{ ...brief, workspaceId: channelId }]).briefs(channelId)).rejects.toThrow(
      "scope",
    );
    await expect(value([{ ...brief, channelId: workspaceId }]).briefs(channelId)).rejects.toThrow(
      "scope",
    );
    await expect(value({}).createChannel("Science")).rejects.toThrow("channel response");
    await expect(value({}).capabilities()).rejects.toThrow("provider response");
    await expect(value([{ ...capability, workspaceId: channelId }]).capabilities()).rejects.toThrow(
      "scope",
    );
    for (const data of [null, {}, { approvedShorts: -1 }, { approvedShorts: 1.5 }])
      await expect(value(data).eligibility(channelId)).rejects.toThrow("approval count");
    for (const data of [
      null,
      {},
      { gemini: true, xai: false, key: "fixture-secret" },
      { gemini: "secret", xai: false },
      { gemini: true, xai: false, unreadable: ["gemini"] },
      { gemini: true, xai: false, keyLast4: {} },
      { gemini: true, xai: false, keyLast4: { gemini: "abc" } },
      { gemini: true, xai: false, keyLast4: { gemini: "abcde" } },
      { gemini: true, xai: false, keyLast4: { unknown: "a1b2" } },
      { gemini: false, xai: false, unreadable: ["gemini"], keyLast4: { gemini: "a1b2" } },
    ])
      await expect(value(data).keys()).rejects.toThrow("key status");
    const stub = setupStub();
    stub.fail = true;
    await expect(new BriefClient(workspaceId, stub.fetch).keys()).rejects.toThrow("unavailable");
  });
});
