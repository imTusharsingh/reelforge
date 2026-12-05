// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Storyboard } from "./storyboard";
import { detail, runId } from "./timeline.fixture";

it("does not load storyboard videos until selected and retries a failed URL", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    const data = { ...detail(), remainingReshoots: {} };
    const [example] = data.steps;
    if (!example) throw new Error("Missing step fixture");
    data.steps = [0, 1].map((i) => ({
      ...example,
      id: `00000000-0000-4000-8000-00000000000${i + 6}`,
      key: `shot-${i}`,
    }));
    data.artifactUrls = data.steps.map((step) => ({
      stepId: step.id,
      artifacts: [
        {
          kind: "clip",
          contentType: "video/mp4",
          url: `/api/v1/runs/${runId}/${step.key}.mp4?signature=first`,
        },
        { kind: "poster", contentType: "image/jpeg", url: `/api/v1/runs/${runId}/${step.key}.jpg` },
      ],
    }));
    const refresh = async (): Promise<void> => {
      await act(async () =>
        root.render(createElement(Storyboard, { detail: { ...data }, busy: false })),
      );
    };
    const rotateSignature = async (signature: string): Promise<string> => {
      const clip = data.artifactUrls[0]!.artifacts[0]!;
      clip.url = clip.url.split("?")[0] + "?signature=" + signature;
      await refresh();
      return clip.url;
    };
    await refresh();
    const click = async (label: string): Promise<void> => {
      const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      if (!button) throw new Error(`Missing button: ${label}`);
      await act(async () => button.click());
    };
    const video = (): HTMLVideoElement | null => host.querySelector("video");

    expect(video()).toBeNull();
    expect(host.querySelectorAll("img[loading=lazy]")).toHaveLength(2);
    await click("Play shot-0 preview");
    const firstUrl = video()?.getAttribute("src");
    expect(firstUrl).toContain("shot-0.mp4");
    const firstVideo = video();
    await rotateSignature("second");
    expect(video()).toBe(firstVideo);
    expect(video()?.getAttribute("src")).toBe(firstUrl);
    await act(async () => video()?.dispatchEvent(new Event("error")));
    expect(video()).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Clip could not load");
    const latestUrl = await rotateSignature("third");
    expect(video()).toBeNull();
    await click("Retry shot-0 preview");
    expect(video()?.getAttribute("src")).toBe(latestUrl);
    expect(host.querySelector('[role="status"]')).toBeNull();
    await click("Play shot-1 preview");
    expect(host.querySelectorAll("video")).toHaveLength(1);
    expect(video()?.getAttribute("src")).toContain("shot-1.mp4");
    await click("Close shot-1 preview");
    expect(video()).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
