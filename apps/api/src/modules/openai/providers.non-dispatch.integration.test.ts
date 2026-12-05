import { describe, expect, it, vi } from "vitest";
import { ProviderFailure, type VideoGenPort } from "@reelforge/ai-providers";
import { randomUUID } from "node:crypto";
import { runsFixture } from "../runs/runs.fixture.js";
import { ProviderLedger } from "./provider-ledger.js";
import { catalog, shot } from "./provider.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("routed known non-dispatch settlement", () => {
  const fixture = runsFixture();

  it.each([false, true])(
    "does not separate the replay marker and hold release (fault: %s)",
    async (fault) => {
      const t = await fixture.tenant();
      const { workspaceId, channelId } = t.run;
      const correlationId = randomUUID();
      const capability = catalog[0]!;
      const port: VideoGenPort = {
        capabilities: () => capability,
        estimate: () => ({ microUsd: 100_000, currency: "USD" }),
        submit: vi.fn().mockRejectedValue(new ProviderFailure("OUTAGE", false)),
        fetch: vi.fn(),
        poll: vi.fn(),
      };
      const ledger = new ProviderLedger(t.db, t.usage);
      if (fault)
        vi.spyOn(t.usage, "release").mockRejectedValueOnce(new Error("ledger unavailable"));
      await expect(
        ledger.submit(port, { ...shot, workspaceId }, correlationId, channelId, correlationId, {
          lock: `scope:${correlationId}`,
          correlations: [correlationId],
        }),
      ).rejects.toThrow(fault ? "ledger unavailable" : "Provider outage");
      const where = { workspaceId, correlationId };
      expect(await t.db.providerRequest.findFirstOrThrow({ where })).toMatchObject({
        errorCode: fault ? "PENDING" : "NOT_DISPATCHED",
        ...(!fault && { responseMetadata: { dispatched: false, costKnown: true } }),
      });
      expect(await t.db.usageReservation.findFirstOrThrow({ where })).toMatchObject({
        status: fault ? "RESERVED" : "RELEASED",
      });
      if (fault) {
        await expect(ledger.assertReplaySafe(workspaceId, [correlationId])).rejects.toThrow(
          "reconcile",
        );
      } else {
        await expect(
          ledger.assertReplaySafe(workspaceId, [correlationId]),
        ).resolves.toBeUndefined();
      }
    },
  );
});
