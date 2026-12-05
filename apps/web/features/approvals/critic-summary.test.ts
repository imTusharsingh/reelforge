// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { detail } from "../timeline/timeline.fixture";
import { CriticSummary } from "./approval-panel";

it("rounds the visible legacy critic score without changing the saved report", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    const run = detail();
    const summary = "Critic score 6.833333333333333/10; novelty 10/10";
    const result = run.steps[0]!.output as { result: { summary: string } };
    result.result.summary = summary;
    await act(async () => root.render(createElement(CriticSummary, { detail: run })));
    expect(host.textContent).toContain("Critic score 6.8/10; novelty 10/10");
    expect(result.result.summary).toBe(summary);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
