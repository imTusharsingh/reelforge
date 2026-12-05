import { ConflictException, ForbiddenException } from "@nestjs/common";
import { defaultProviderModels } from "@reelforge/ai-providers";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkspaceContext } from "../identity/identity.types.js";
import { ProviderKeyUnavailable } from "../openai/provider-keys.js";
import { workspaceModelsInvalidCode } from "../openai/workspace-models.js";
import { workspaceInsightLlm } from "./performance-intelligence.provider.js";

const context: WorkspaceContext = {
  workspaceId: "00000000-0000-4000-8000-000000000001",
  userId: "00000000-0000-4000-8000-000000000002",
  role: "OWNER",
};
const key = "AIza" + "mR4".repeat(12);
const input = {
  correlationId: "00000000-0000-4000-8000-000000000003",
  channelId: "channel",
  currentWindow: { startDate: "2026-01-01", endDate: "2026-01-07" },
  previousWindow: { startDate: "2025-12-25", endDate: "2025-12-31" },
  kpis: [],
  dimensions: [],
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("uses the current workspace selection for Gemini insights, never the environment model", async () => {
  const dispatch = vi.fn<typeof fetch>().mockResolvedValueOnce(
    Response.json({
      id: "sample-insight",
      status: "completed",
      steps: [
        { type: "model_output", content: [{ type: "text", text: '{"narrative":"Views fell."}' }] },
      ],
    }),
  );
  vi.stubGlobal("fetch", dispatch);
  vi.stubEnv("GEMINI_TEXT_MODEL", "unused-env-model");
  const resolve = vi.fn().mockResolvedValue({
    ...defaultProviderModels,
    text: "selected-workspace-text",
  });
  const llm = await workspaceInsightLlm(
    { insightKey: vi.fn().mockResolvedValue(key) },
    { resolve },
  )(context);

  await expect(llm.generate(input)).resolves.toMatchObject({
    narrative: "Views fell.",
    provenance: { modelVersion: "selected-workspace-text" },
  });
  expect(resolve).toHaveBeenCalledExactlyOnceWith(context);
  expect(JSON.parse(String(dispatch.mock.calls[0]?.[1]?.body))).toMatchObject({
    model: "selected-workspace-text",
  });
});

it("keeps deterministic summaries for unavailable credentials and invalid model settings", async () => {
  const dispatch = vi.fn<typeof fetch>().mockRejectedValue(new Error("Unexpected request"));
  vi.stubGlobal("fetch", dispatch);
  const resolve = vi.fn();
  const insightKey = vi
    .fn()
    .mockRejectedValueOnce(new ProviderKeyUnavailable())
    .mockResolvedValue(key);
  const factory = workspaceInsightLlm({ insightKey }, { resolve });
  expect((await factory(context)).isConfigured()).toBe(false);
  expect(resolve).not.toHaveBeenCalled();

  resolve.mockRejectedValueOnce(new ConflictException({ code: workspaceModelsInvalidCode }));
  expect((await factory(context)).isConfigured()).toBe(false);
  expect(dispatch).not.toHaveBeenCalled();

  resolve.mockRejectedValueOnce(new ForbiddenException("Workspace access denied"));
  await expect(factory(context)).rejects.toThrow("Workspace access denied");
});
