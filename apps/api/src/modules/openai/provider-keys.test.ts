import type { ExecutionContext } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { defaultProviderModels } from "@reelforge/ai-providers";
import { ProvidersRuntime } from "./providers.runtime.js";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database, WorkspaceContext } from "../identity/identity.types.js";
import { TokenVault } from "../social-accounts/token-vault.js";
import { ProviderKeys, parseVendor } from "./provider-keys.js";
import { ProvidersController } from "./providers.controller.js";
import { WorkspaceService } from "../workspace/workspace.service.js";
import { AuthGuard, type AuthenticatedRequest } from "../identity/auth.guard.js";
const key = "AIza" + "aB1".repeat(12);
const context: WorkspaceContext = {
  workspaceId: "00000000-0000-4000-8000-000000000001",
  userId: "owner",
  role: "OWNER",
};
function setup(): {
  keys: ProviderKeys;
  vault: TokenVault;
  delegate: {
    updateMany: ReturnType<typeof vi.fn>;
    upsert: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
} {
  const delegate = {
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    upsert: vi.fn().mockResolvedValue({}),
    findMany: vi.fn().mockResolvedValue([]),
    findUnique: vi.fn().mockResolvedValue(null),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
  };
  const vault = new TokenVault(randomBytes(32).toString("base64url"));
  return {
    keys: new ProviderKeys({ providerKey: delegate } as unknown as Database, vault),
    vault,
    delegate,
  };
}
afterEach(() => vi.unstubAllEnvs());
describe("write-only provider credentials", () => {
  it("encrypts at rest, never echoes keys and binds AAD to workspace/provider", async () => {
    const { keys, delegate } = setup();
    const logger = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await keys.write(context, "gemini", { key: key });
    expect(result).toEqual({ configured: true });
    expect(JSON.stringify(delegate.upsert.mock.calls).includes(key)).toBe(false);
    const encrypted = delegate.upsert.mock.calls[0]![0].create;
    delegate.findUnique.mockResolvedValue(encrypted);
    expect((await keys.resolve(context, "gemini")) === key).toBe(true);
    await expect(keys.resolve({ ...context, workspaceId: "other" }, "gemini")).rejects.toThrow();
    await expect(keys.resolve(context, "xai")).rejects.toThrow();
    delegate.findMany.mockResolvedValue([encrypted]);
    expect(await keys.configured(context, true)).toEqual({
      gemini: true,
      xai: false,
      keyLast4: { gemini: key.slice(-4) },
    });
    expect(delegate.updateMany.mock.calls.length).toBe(0);
    expect(logger.mock.calls.length).toBe(0);
    logger.mockRestore();
    await keys.remove(context, "gemini");
    expect(delegate.deleteMany).toHaveBeenCalledWith({
      where: { workspaceId: context.workspaceId, providerId: "gemini" },
    });
  });
  it("conditions a lazy hint write on the exact legacy credential read", async () => {
    const { keys, delegate, vault } = setup();
    const encrypted = vault.encrypt(key, `${context.workspaceId}:gemini`);
    delegate.findMany.mockResolvedValue([{ ...encrypted, providerId: "gemini", keyLast4: null }]);
    delegate.updateMany.mockResolvedValue({ count: 0 }); // Replaced or removed after the read.
    await keys.configured(context, true);
    expect(delegate.updateMany.mock.calls.length).toBe(1);
    const { where, data } = delegate.updateMany.mock.calls[0]![0];
    expect(where.nonce === encrypted.nonce).toBe(true);
    expect(where.workspaceId).toBe(context.workspaceId);
    expect(where.providerId).toBe("gemini");
    expect(where.keyLast4).toBeNull();
    expect(data).toEqual({ keyLast4: key.slice(-4) });
    expect(delegate.upsert.mock.calls.length).toBe(0);
  });
  it("derives and repairs a stale suffix after only the encrypted fields change", async () => {
    const { keys, delegate, vault } = setup();
    await keys.write(context, "gemini", { key });
    const original = delegate.upsert.mock.calls[0]![0].create;
    const replacement = "AIza" + "mR4".repeat(12);
    const encrypted = vault.encrypt(replacement, `${context.workspaceId}:gemini`);
    delegate.findMany.mockResolvedValue([{ ...original, ...encrypted }]);

    expect(await keys.configured(context, true)).toEqual({
      gemini: true,
      xai: false,
      keyLast4: { gemini: replacement.slice(-4) },
    });
    expect(delegate.updateMany.mock.calls.length).toBe(1);
    const { where, data } = delegate.updateMany.mock.calls[0]![0];
    expect(where.nonce === encrypted.nonce).toBe(true);
    expect(where.workspaceId).toBe(context.workspaceId);
    expect(where.providerId).toBe("gemini");
    expect(where.keyLast4).toBe(key.slice(-4));
    expect(data).toEqual({ keyLast4: replacement.slice(-4) });
  });
  it("omits the hint on a short legacy key and rejects short replacements", async () => {
    const { keys, delegate, vault } = setup();
    const short = "aB1".repeat(2);
    await expect(keys.write(context, "gemini", { key: short })).rejects.toMatchObject({
      response: { code: "INVALID_KEY" },
    });
    expect(delegate.upsert.mock.calls.length).toBe(0);
    delegate.findMany.mockResolvedValue([
      {
        providerId: "gemini",
        keyLast4: null,
        ...vault.encrypt(short, `${context.workspaceId}:gemini`),
      },
    ]);
    expect(await keys.configured(context, true)).toEqual({
      gemini: false,
      xai: false,
      unreadable: ["gemini"],
    });
    expect(delegate.updateMany.mock.calls.length).toBe(0);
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
    expect(delegate.upsert.mock.calls.length).toBe(0);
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
    const fetcher = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("live forbidden"));
    try {
      expect(await failedVault.configured(context, true)).toEqual({
        gemini: false,
        xai: false,
        unreadable: ["gemini"],
      });
      expect(fetcher.mock.calls.length).toBe(0);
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
    expect(delegate.upsert.mock.calls.length).toBe(0);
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
      expect((await keys.insightKey({ ...context, role: "EDITOR" })) === workspaceKey).toBe(true);
      await expect(
        keys.requireGenerationKey({ ...context, role: "EDITOR" }),
      ).resolves.toBeUndefined();
    },
  );
  it("authenticates every API action and makes health entirely offline", async () => {
    const { keys, delegate } = setup();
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
    const encrypted = delegate.upsert.mock.calls[0]![0].create;
    delegate.findMany.mockResolvedValue([{ ...encrypted, keyLast4: null }]);
    const legacy = await controller.status(request, context.workspaceId);
    expect(legacy).toEqual({ gemini: true, xai: false });
    expect(delegate.updateMany.mock.calls.length).toBe(0);
    const health = await controller.health(request, context.workspaceId);
    const healthBody = JSON.stringify(health);
    expect(health).toHaveLength(6);
    expect(healthBody.includes(key.slice(-4))).toBe(false);
    expect(healthBody.includes("keyLast4")).toBe(false);
    expect(delegate.updateMany.mock.calls.length).toBe(0);

    const status = await controller.status(request, context.workspaceId, "1");
    const body = JSON.stringify(status);
    for (const privateValue of [key, encrypted.ciphertext, encrypted.nonce, encrypted.tag]) {
      expect(body.includes(privateValue)).toBe(false);
      expect(healthBody.includes(privateValue)).toBe(false);
    }
    expect(status).toEqual({ gemini: true, xai: false, keyLast4: { gemini: key.slice(-4) } });
    expect(delegate.updateMany.mock.calls.length).toBe(1);

    await controller.remove(request, context.workspaceId, "gemini");
    expect(delegate.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { workspaceId: context.workspaceId, providerId: "gemini" },
    });
    delegate.findMany.mockResolvedValue([]);
    expect(await controller.status(request, context.workspaceId, "1")).toEqual({
      gemini: false,
      xai: false,
    });
    expect(fetcher.mock.calls.length).toBe(0);
    fetcher.mockRestore();
    workspaces.context.mockRejectedValue(new Error("Cross-workspace access denied"));
    await expect(controller.health(request, "other")).rejects.toThrow("Cross-workspace");
  });
  it("serves hint-free legacy GETs and includes the suffix on opted-in GETs", async () => {
    const { keys, delegate, vault } = setup();
    const encrypted = vault.encrypt(key, `${context.workspaceId}:gemini`);
    delegate.findMany.mockResolvedValue([{ ...encrypted, providerId: "gemini", keyLast4: null }]);
    const module = await Test.createTestingModule({
      controllers: [ProvidersController],
      providers: [
        { provide: ProviderKeys, useValue: keys },
        { provide: WorkspaceService, useValue: { context: (): WorkspaceContext => context } },
        { provide: ProvidersRuntime, useValue: {} },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate: (execution: ExecutionContext): boolean => {
          const request = execution.switchToHttp().getRequest<AuthenticatedRequest>();
          Object.assign(request, { principal: { userId: context.userId } });
          return true;
        },
      })
      .compile();
    const app = module.createNestApplication({ logger: false });
    try {
      await app.init();
      const client = request(app.getHttpServer());
      const route = `/workspaces/${context.workspaceId}/providers/keys`;
      const legacy = await client.get(route);
      const optIn = await client.get(`${route}?hints=1`);
      for (const response of [legacy, optIn]) {
        expect(response.status).toBe(200);
        for (const value of [key, encrypted.ciphertext, encrypted.nonce, encrypted.tag])
          expect(response.text.includes(value)).toBe(false);
      }
      expect(legacy.body).toEqual({ gemini: true, xai: false });
      expect(optIn.body).toEqual({ gemini: true, xai: false, keyLast4: { gemini: key.slice(-4) } });
      expect(delegate.updateMany.mock.calls.length).toBe(1);
    } finally {
      await app.close();
    }
  });
  it.each(["VIEWER", "EDITOR", "OWNER"] as const)(
    "returns the derived hint to a %s when repair is unavailable",
    async (role) => {
      const { keys, delegate, vault } = setup();
      const encrypted = vault.encrypt(key, `${context.workspaceId}:gemini`);
      delegate.findMany.mockResolvedValue([{ ...encrypted, providerId: "gemini", keyLast4: null }]);
      delegate.updateMany.mockRejectedValue(new Error("Repair unavailable"));
      const workspaces = { context: vi.fn().mockResolvedValue({ ...context, role }) };
      const controller = new ProvidersController(
        keys,
        workspaces as unknown as WorkspaceService,
        {} as ProvidersRuntime,
      );
      const request = { principal: { userId: context.userId } } as AuthenticatedRequest;
      expect(await controller.status(request, context.workspaceId, "1")).toEqual({
        gemini: true,
        xai: false,
        keyLast4: { gemini: key.slice(-4) },
      });
      expect(delegate.updateMany.mock.calls.length).toBe(role === "OWNER" ? 1 : 0);
    },
  );
});
