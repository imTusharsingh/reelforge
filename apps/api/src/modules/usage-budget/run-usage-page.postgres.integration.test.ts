import { randomUUID } from "node:crypto";
import { defaultBrief } from "@reelforge/contracts";
import { createDatabaseClient } from "@reelforge/database";
import { afterAll, describe, expect, it } from "vitest";
import { UsageBudgetService } from "./usage-budget.service.js";

const databaseUrl = process.env.DATABASE_URL;
const clockMs = Date.parse("2026-11-10T08:00:00.000Z");
const clock = (): Date => new Date(clockMs);

describe.skipIf(!databaseUrl)("batched run usage in PostgreSQL", () => {
  const db = databaseUrl ? createDatabaseClient(databaseUrl) : undefined;
  const workspaces: string[] = [];
  const users: string[] = [];
  async function tenant(): Promise<{
    workspaceId: string;
    channelId: string;
    viewer: { workspaceId: string; userId: string; role: "VIEWER" };
  }> {
    if (!db) throw new Error("Database unavailable");
    const [workspaceId, channelId, userId] = [randomUUID(), randomUUID(), randomUUID()];
    workspaces.push(workspaceId);
    users.push(userId);
    await db.workspace.create({ data: { id: workspaceId, name: "Batched usage fixture" } });
    await db.user.create({ data: { id: userId, email: `${userId}@fixture.invalid` } });
    await db.workspaceMembership.create({ data: { workspaceId, userId, role: "VIEWER" } });
    await db.channel.create({
      data: { id: channelId, workspaceId, name: "Usage fixture", status: "PAUSED" },
    });
    return { workspaceId, channelId, viewer: { workspaceId, userId, role: "VIEWER" } };
  }
  afterAll(async () => {
    if (!db) return;
    await db.workspace.deleteMany({ where: { id: { in: workspaces } } });
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.$disconnect();
  });
  async function runUsageFixture(
    t: Awaited<ReturnType<typeof tenant>>,
  ): Promise<{ runs: string[]; cap: number }> {
    if (!db) throw new Error("Database unavailable");
    const document = defaultBrief({
      niche: "Science",
      audience: "Adults",
      language: "English",
      voiceId: "Kore",
      cadence: { shortsPerDay: 1, localTime: "18:00", timezone: "UTC" },
    });
    const brief = await db.channelBrief.create({
      data: { workspaceId: t.workspaceId, channelId: t.channelId, version: 1, document },
    });
    const runs = Array.from({ length: 10 }, () => randomUUID());
    await db.videoRun.createMany({
      data: runs.map((id, index) => ({
        id,
        workspaceId: t.workspaceId,
        channelId: t.channelId,
        channelBriefId: brief.id,
        idempotencyKey: id,
        correlationId: randomUUID(),
        createdAt: new Date(clockMs + index),
        inputSnapshot: index === 7 ? {} : { brief: document },
      })),
    });
    const [first, second, third, fourth] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const newestSteps = [first, second, third, fourth];
    const keys = ["quality:packaging", "PLANNING", "PLANNING", "PLANNING"];
    await db.videoRunStep.createMany({
      data: newestSteps.map((id, index) => ({
        id,
        workspaceId: t.workspaceId,
        runId: runs[index === 1 ? 9 : index === 2 ? 8 : index === 3 ? 7 : 9]!,
        idempotencyKey: id,
        key: keys[index]!,
        state: "SUCCEEDED",
        input: {},
        ...(index === 0
          ? {
              output: {
                result: {
                  packaging: {
                    title: "A batched Short",
                    description: "Fixture",
                    tags: ["science"],
                    coverFrameTimestampMs: 1000,
                    containsSyntheticMedia: true,
                  },
                },
              },
            }
          : {}),
        costMinor: index === 0 ? 0 : index === 1 ? 13 : 0,
      })),
    });
    await db.providerRequest.createMany({
      data: [
        { correlationId: first, actualCost: "0.30", currency: "USD" },
        { correlationId: third, actualCost: "0.10", currency: "EUR" },
      ].map((row) => ({
        ...row,
        workspaceId: t.workspaceId,
        channelId: t.channelId,
        providerId: "fixture",
        capabilityId: "llm",
        status: "SUCCEEDED",
      })),
    });
    await db.usageReservation.createMany({
      data: [
        { correlationId: first, status: "COMMITTED", amountMinor: 30n, committedMinor: 30n },
        { correlationId: second, status: "RESERVED", amountMinor: 13n, committedMinor: null },
        { correlationId: fourth, status: "COMMITTED", amountMinor: 10n, committedMinor: 0n },
      ].map((entry) => ({
        ...entry,
        status: entry.status as "COMMITTED" | "RESERVED",
        committedAt: entry.status === "COMMITTED" ? clock() : null,
        workspaceId: t.workspaceId,
        channelId: t.channelId,
        currency: "USD",
        idempotencyKey: entry.correlationId,
        category: "LLM",
        expiresAt: new Date(clockMs + 60000),
      })),
    });
    return { runs, cap: Math.min(800, document.budgetPolicy.hardCapMinor) };
  }

  it("batches isolated run pages without replacing unavailable USD data with zero", async () => {
    const t = await tenant();
    const foreign = await tenant();
    const { runs, cap } = await runUsageFixture(t);
    await runUsageFixture(foreign);
    const usage = new UsageBudgetService(db! as never, clock);
    const result = await usage.listRunUsage(t.viewer, 1);
    expect(result).toMatchObject({ page: 1, pageSize: 8, total: 10 });
    expect(result.runs.map(({ id }) => id)).toEqual(runs.slice(2).reverse());
    expect(result.runs[0]).toMatchObject({
      title: "A batched Short",
      state: "PLANNING",
      availableMinor: cap - 13,
      billing: { reservedMinor: 13, committedMinor: 30 },
    });
    expect(result.runs[1]?.billing).toBeNull();
    expect(result.runs[2]).toMatchObject({
      availableMinor: null,
      billing: { reservedMinor: 0, committedMinor: 0 },
    });
    const breakdown = await usage.runBreakdown(t.viewer, runs[9]!);
    expect(breakdown.totals.currencies.find(({ currency }) => currency === "USD")).toMatchObject({
      ...result.runs[0]?.billing,
      actualMinor: 0,
    });
    const older = await usage.listRunUsage(t.viewer, 99);
    expect(older).toMatchObject({ page: 2, total: 10 });
    expect(older.runs.map(({ id }) => id)).toEqual(runs.slice(0, 2).reverse());
  });
});
