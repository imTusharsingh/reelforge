import { randomUUID } from "node:crypto";
import { defaultProviderModels } from "@reelforge/ai-providers";
import { describe, expect, it, vi } from "vitest";
import { RunsService } from "../runs/runs.service.js";
import { runsFixture } from "../runs/runs.fixture.js";
import { runProviderModels } from "./run-provider-models.js";
import { WorkspaceModels } from "./workspace-models.js";

describe.skipIf(!process.env.DATABASE_URL)("queued run model settings", () => {
  const fixture = runsFixture();

  it("pins a workspace selection and does not reinterpret it on retry or restart", async () => {
    const t = await fixture.tenant();
    const settings = new WorkspaceModels(t.db);
    const auth = { requireGenerationKey: vi.fn(), pinGenerationKeys: vi.fn() };
    const service = new RunsService(t.store, t.artifacts, auth, settings);
    const key = randomUUID();
    const queued = await service.create(t.context, t.brief.id, key);
    expect(queued.inputSnapshot).toMatchObject({ providerModels: defaultProviderModels });

    // Even unresolvable new settings cannot change a snapshotted run or its idempotent replay.
    await t.db.workspace.update({
      where: { id: t.context.workspaceId },
      data: { providerModels: { ...defaultProviderModels, text: "unknown-model" } },
    });
    const restarted = new RunsService(t.store, t.artifacts, auth, new WorkspaceModels(t.db));
    const loaded = await restarted.store.get(t.context, queued.id);
    expect(runProviderModels(loaded.inputSnapshot)).toEqual(defaultProviderModels);
    expect(await restarted.create(t.context, t.brief.id, key)).toMatchObject({ id: queued.id });
    await expect(restarted.create(t.context, t.brief.id, randomUUID())).rejects.toMatchObject({
      response: { code: "WORKSPACE_PROVIDER_MODELS_INVALID" },
    });
  });
});
