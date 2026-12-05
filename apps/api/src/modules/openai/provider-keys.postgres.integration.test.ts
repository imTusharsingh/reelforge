import { isDeepStrictEqual } from "node:util";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabaseClient } from "@reelforge/database";
import { ProviderKeys } from "./provider-keys.js";
import { TokenVault } from "../social-accounts/token-vault.js";
const url = process.env.DATABASE_URL;
describe.skipIf(!url)("workspace provider key persistence", () => {
  const db = url ? createDatabaseClient(url) : undefined;
  const first = randomUUID(),
    second = randomUUID();
  const context = { workspaceId: first, userId: "verified-owner", role: "OWNER" as const };
  beforeAll(async () => {
    await db?.workspace.createMany({
      data: [
        { id: first, name: "provider-keys" },
        { id: second, name: "other-provider-keys" },
      ],
    });
  });
  afterAll(async () => {
    await db?.workspace.deleteMany({ where: { id: { in: [first, second] } } });
    await db?.$disconnect();
  });
  it("isolates encrypted provider keys by workspace and rejects viewer writes", async () => {
    if (!db) throw new Error("Postgres required");
    const keys = new ProviderKeys(db, new TokenVault(randomBytes(32).toString("base64url")));
    const key = "AIza" + "aB1".repeat(12);
    expect(
      isDeepStrictEqual(await keys.write(context, "gemini", { key }), {
        configured: true,
      }),
    ).toBe(true);
    const row = await db.providerKey.findUniqueOrThrow({
      where: { workspaceId_providerId: { workspaceId: first, providerId: "gemini" } },
    });
    expect(row.ciphertext.includes(key)).toBe(false);
    expect(row.keyLast4 === key.slice(-4)).toBe(true);
    expect(row.schemaVersion).toBe("1.0");
    expect(
      isDeepStrictEqual(await keys.configured({ ...context, workspaceId: second }, true), {
        gemini: false,
        xai: false,
      }),
    ).toBe(true);
    await keys.remove({ ...context, workspaceId: second }, "gemini");
    expect(
      isDeepStrictEqual(await keys.configured(context, true), {
        gemini: true,
        xai: false,
        keyLast4: { gemini: key.slice(-4) },
      }),
    ).toBe(true);
    const replacement = "AIza" + "mR4".repeat(12);
    await keys.write(context, "gemini", { key: replacement });
    const saved = await db.providerKey.findUniqueOrThrow({
      where: { workspaceId_providerId: { workspaceId: first, providerId: "gemini" } },
      select: { keyLast4: true },
    });
    expect(saved.keyLast4 === replacement.slice(-4)).toBe(true);
    expect(
      isDeepStrictEqual(await keys.configured(context, true), {
        gemini: true,
        xai: false,
        keyLast4: { gemini: replacement.slice(-4) },
      }),
    ).toBe(true);
    await expect(
      keys.write({ ...context, role: "VIEWER" }, "gemini", { key: "forbidden" }),
    ).rejects.toThrow();
    await keys.remove(context, "gemini");
    expect(
      isDeepStrictEqual(await keys.configured(context, true), { gemini: false, xai: false }),
    ).toBe(true);
  });
  it("backfills only a readable legacy credential in the requested workspace", async () => {
    if (!db) throw new Error("Postgres required");
    const vault = new TokenVault(randomBytes(32).toString("base64url"));
    const keys = new ProviderKeys(db, vault);
    const key = "xai-" + "bC2".repeat(12);
    for (const workspaceId of [first, second]) {
      await db.providerKey.create({
        data: {
          workspaceId,
          providerId: "xai",
          ...vault.encrypt(key, `${workspaceId}:xai`),
        },
      });
    }
    expect(
      isDeepStrictEqual(await keys.configured(context, true), {
        gemini: false,
        xai: true,
        keyLast4: { xai: key.slice(-4) },
      }),
    ).toBe(true);
    const hint = (workspaceId: string): Promise<{ keyLast4: string | null }> =>
      db.providerKey.findUniqueOrThrow({
        where: { workspaceId_providerId: { workspaceId, providerId: "xai" } },
        select: { keyLast4: true },
      });
    expect(isDeepStrictEqual(await hint(first), { keyLast4: key.slice(-4) })).toBe(true);
    expect(isDeepStrictEqual(await hint(second), { keyLast4: null })).toBe(true);
  });
});
