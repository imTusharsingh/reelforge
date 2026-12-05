import { afterEach, describe, expect, it, vi } from "vitest";
import * as claims from "../../render-task/run-render-claim.js";
import { AuditService } from "../admin/audit.service.js";
import { EmergencyStopService } from "../admin/emergency-stop.service.js";
import { runsFixture } from "../runs/runs.fixture.js";
import { createRun, fakeEcs } from "./fargate-reconciliation.fixture.js";

describe.skipIf(!process.env.DATABASE_URL)("case-insensitive emergency channel stop", () => {
  const fixture = runsFixture();
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("prevents RunTask when the owner stops the uppercase channel after the permit", async () => {
    const { t, run, job } = await createRun(fixture);
    const ecs = fakeEcs();
    const stops = new EmergencyStopService(t.db, new AuditService(t.db));
    const permit = claims.assertRenderLaunchAuthorized;
    const channelId = run.channelId.toUpperCase();
    vi.spyOn(claims, "assertRenderLaunchAuthorized").mockImplementationOnce(async (...args) => {
      await permit(...args);
      await expect(
        stops.set(t.context, {
          scope: "CHANNEL",
          channelId,
          active: true,
          reason: "Stop before RunTask",
        }),
      ).resolves.toMatchObject({ active: true, channelId: run.channelId });
    });
    await t.engine.process(job);
    expect(ecs.deliveries).toHaveLength(0);
    expect(await t.db.runRenderTask.findFirst({ where: { runId: run.id } })).toMatchObject({
      dispatchAuthorized: true,
      taskArn: null,
    });
    expect(await t.db.emergencyStop.findFirst({ where: { channelId } })).toMatchObject({
      active: true,
      scopeKey: `channel:${run.channelId}`,
    });
    await expect(stops.check({ ...t.context, channelId })).resolves.toMatchObject({
      stopped: true,
      scope: "CHANNEL",
    });
    await expect(
      stops.set(t.context, {
        scope: "CHANNEL",
        channelId,
        active: false,
        expectedVersion: 1,
        reason: "Incident resolved",
      }),
    ).resolves.toMatchObject({ active: false, channelId: run.channelId, version: 2 });
  });
});
