import { expect, it, vi } from "vitest";
import { GeminiInsightReportLlm } from "./gemini.legacy.js";

const key = "AIza" + "mR4".repeat(12);
const input = {
  correlationId: "00000000-0000-4000-8000-000000000001",
  channelId: "channel",
  currentWindow: { startDate: "2026-01-01", endDate: "2026-01-07" },
  previousWindow: { startDate: "2025-12-25", endDate: "2025-12-31" },
  kpis: [],
  dimensions: [],
};

it("uses the supplied workspace credential and validates the Gemini narrative", async () => {
  const response = (value: unknown): Response =>
    Response.json({
      id: "sample-insight",
      status: "completed",
      steps: [{ type: "model_output", content: [{ type: "text", text: JSON.stringify(value) }] }],
    });
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(response({ narrative: "Views fell." }))
    .mockResolvedValueOnce(response({ note: "No narrative" }));
  const insight = new GeminiInsightReportLlm(key, "text-model", fetcher);
  expect(insight.isConfigured()).toBe(true);
  await expect(insight.generate(input)).resolves.toMatchObject({
    narrative: "Views fell.",
    provenance: { modelVersion: "text-model" },
  });
  expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("x-goog-api-key")).toBe(key);
  await expect(insight.generate(input)).rejects.toMatchObject({
    code: "UNKNOWN",
    providerCalled: true,
  });
});

it("does not call Gemini with a malformed key", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const insight = new GeminiInsightReportLlm(` ${key}`, "text-model", fetcher);
  expect(insight.isConfigured()).toBe(false);
  await expect(insight.generate(input)).rejects.toMatchObject({
    code: "INVALID_KEY",
    providerCalled: false,
  });
  expect(fetcher).not.toHaveBeenCalled();
});
