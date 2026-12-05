import { defaultProviderModels } from "@reelforge/ai-providers";
import type { ProvidersRuntime } from "./providers.runtime.js";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database, WorkspaceContext } from "../identity/identity.types.js";
import { TokenVault } from "../social-accounts/token-vault.js";
import { ProviderKeys, parseVendor } from "./provider-keys.js";
import { ProvidersController } from "./providers.controller.js";
import type { WorkspaceService } from "../workspace/workspace.service.js";
import type { AuthenticatedRequest } from "../identity/auth.guard.js";
const key = "AIza" + "aB1".repeat(12);
const context: WorkspaceContext = {
  workspaceId: "00000000-0000-4000-8000-000000000001",
  userId: "owner",
  role: "OWNER",
};
function setup(): {
  keys: ProviderKeys;
  delegate: {
    upsert: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
} {
  const delegate = {
    upsert: vi.fn().mockResolvedValue({}),
    findMany: vi.fn().mockResolvedValue([]),
    findUnique: vi.fn().mockResolvedValue(null),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
  };
  return {
    keys: new ProviderKeys(
      { providerKey: delegate } as unknown as Database,
      new TokenVault(randomBytes(32).toString("base64url")),
    ),
    delegate,
  };
}
afterEach(() => vi.unstubAllEnvs());
describe("write-only provider credentials", () => {
  it("encrypts at rest, never echoes keys and binds AAD to workspace/provider", async () => {
    const { keys, delegate } = setup();
    const logger = vi.spyOn(console, "log");
    const result = await keys.write(context, "gemini", { key: key });
    expect(result).toEqual({ configured: true });
    expect(JSON.stringify(delegate.upsert.mock.calls)).not.toContain(key);
    const encrypted = delegate.upsert.mock.calls[0]![0].create;
    delegate.findUnique.mockResolvedValue(encrypted);
    expect(await keys.resolve(context, "gemini")).toBe(key);
    await expect(keys.resolve({ ...context, workspaceId: "other" }, "gemini")).rejects.toThrow();
    await expect(keys.resolve(context, "xai")).rejects.toThrow();
    expect(logger).not.toHaveBeenCalled();
    logger.mockRestore();
    delegate.findMany.mockResolvedValue([encrypted]);
    expect(await keys.configured(context)).toEqual({ gemini: true, xai: false });
    await keys.remove(context, "gemini");
    expect(delegate.deleteMany).toHaveBeenCalledWith({
      where: { workspaceId: context.workspaceId, providerId: "gemini" },
    });
  });
  it("rejects viewer/editor writes, absent context, invalid input and unconfigured encryption", async () => {
    const { keys, delegate } = setup();
    for (const role of ["EDITOR", "VIEWER"] as const)
      await expect(keys.write({ ...context, role }, "gemini", { key: "secret" })).rejects.toThrow(
        "Workspace owner",
      );
    await expect(keys.configured({ ...context, userId: "" })).rejects.toThrow();
    await expect(keys.write(context, "gemini", { key: "", extra: true })).rejects.toThrow(
      "required",
    );
    await expect(
      new ProviderKeys(
        { providerKey: delegate } as unknown as Database,
        new TokenVault(undefined),
      ).write(context, "gemini", { key }),
    ).rejects.toThrow();
    expect(delegate.upsert).not.toHaveBeenCalled();
    expect(() => parseVendor("unsupported")).toThrow();
    expect(parseVendor("xai")).toBe("xai");
    expect(await keys.resolve(context, "gemini")).toBeUndefined();
    delegate.findUnique.mockResolvedValue({ keyVersion: "future" });
    await expect(keys.resolve(context, "gemini")).rejects.toThrow("saved provider key");
  });
  it("distinguishes saved keys that the local vault can no longer read without probing providers", async () => {
    const { keys, delegate } = setup();
    await keys.write(context, "gemini", { key });
    const encrypted = delegate.upsert.mock.calls[0]![0].create;
    delegate.findMany.mockResolvedValue([encrypted]);
    const failedVault = new ProviderKeys(
      { providerKey: delegate } as unknown as Database,
      new TokenVault(randomBytes(32).toString("base64url")),
    );
    const fetcher = vi.spyOn(globalThis, "fetch");
    try {
      expect(await failedVault.configured(context)).toEqual({
        gemini: false,
        xai: false,
        unreadable: ["gemini"],
      });
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      fetcher.mockRestore();
    }
  });
  it("rejects malformed keys before encryption and storage", async () => {
    const { keys, delegate } = setup();
    await expect(keys.write(context, "gemini", { key: ` ${key}` })).rejects.toMatchObject({
      response: { code: "INVALID_KEY" },
    });
    await expect(keys.write(context, "xai", { key })).rejects.toMatchObject({
      response: { code: "INVALID_KEY" },
    });
    expect(delegate.upsert).not.toHaveBeenCalled();
  });
  it.each(["development", "production"])(
    "requires workspace credentials in %s even when server keys exist",
    async (mode) => {
      const { keys, delegate } = setup();
      vi.stubEnv("NODE_ENV", mode);
      vi.stubEnv("GEMINI_API_KEY", key);
      vi.stubEnv("XAI_API_KEY", "xai-" + "bC2".repeat(12));
      expect(await keys.configured(context)).toEqual({ gemini: false, xai: false });
      expect(await keys.resolve(context, "gemini")).toBeUndefined();
      expect(await keys.resolve(context, "xai")).toBeUndefined();
      expect(await keys.insightKey({ ...context, role: "EDITOR" })).toBeUndefined();
      await expect(keys.requireGenerationKey(context)).rejects.toMatchObject({
        response: { code: "WORKSPACE_GEMINI_KEY_REQUIRED" },
      });
      const workspaceKey = "AIza" + "mR4".repeat(12);
      await keys.write(context, "gemini", { key: workspaceKey });
      delegate.findUnique.mockResolvedValue(delegate.upsert.mock.calls[0]![0].create);
      expect(await keys.insightKey({ ...context, role: "EDITOR" })).toBe(workspaceKey);
      await expect(
        keys.requireGenerationKey({ ...context, role: "EDITOR" }),
      ).resolves.toBeUndefined();
    },
  );
  it("authenticates every API action and makes health entirely offline", async () => {
    const { keys } = setup();
    const workspaces = { context: vi.fn().mockResolvedValue(context) };
    const controller = new ProvidersController(
      keys,
      workspaces as unknown as WorkspaceService,
      {
        videoState: () => new Map(),
        modelSelection: () => defaultProviderModels,
      } as unknown as ProvidersRuntime,
    );
    const request = { principal: { userId: "owner" } } as AuthenticatedRequest;
    for (const name of ["VIDEO", "IMAGE", "TEXT", "TTS", "MUSIC"])
      vi.stubEnv(`GEMINI_${name}_MODEL`, name.toLowerCase());
    vi.stubEnv("XAI_VIDEO_MODEL", "fallback");
    const fetcher = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("live forbidden"));
    expect(await controller.write(request, context.workspaceId, "gemini", { key })).toEqual({
      configured: true,
    });
    await controller.remove(request, context.workspaceId, "gemini");
    const health = await controller.health(request, context.workspaceId);
    expect(health).toHaveLength(6);
    expect(JSON.stringify(health)).not.toContain("secret");
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockRestore();
    workspaces.context.mockRejectedValue(new Error("Cross-workspace access denied"));
    await expect(controller.health(request, "other")).rejects.toThrow("Cross-workspace");
  });
});
