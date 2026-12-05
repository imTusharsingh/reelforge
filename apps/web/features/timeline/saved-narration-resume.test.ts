// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SavedNarrationResume } from "./saved-narration-resume";
import { detail } from "./timeline.fixture";

vi.mock("../../components/studio-workspace-context", () => ({
  useActiveWorkspace: (): { role: "OWNER" } => ({ role: "OWNER" }),
}));

it("requires deliberate approval before resuming with the original run cap", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    const data = { ...detail(), remainingReshoots: {}, pinnedHardCapMinor: 550 };
    data.run.state = "FAILED";
    data.run.pauseReason = "NARRATION_TOO_SHORT";
    data.steps = [{ ...data.steps[0]!, key: "media:narration", state: "SUCCEEDED" }];
    const resume = vi.fn().mockResolvedValue(undefined);
    await act(async () =>
      root.render(createElement(SavedNarrationResume, { detail: data, busy: false, resume })),
    );
    const button = host.querySelector("button")!;
    expect(button.disabled).toBe(true);
    expect(host.textContent).toContain("$5.50 cap");
    await act(async () => host.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    await act(async () => button.click());
    expect(resume).toHaveBeenCalledOnce();
    expect(button.disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
