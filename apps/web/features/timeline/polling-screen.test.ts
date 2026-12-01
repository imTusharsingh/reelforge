// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunScreen } from "./run-screen";
import { detail, runId, workspaceId } from "./timeline.fixture";
vi.mock("../../components/studio-workspace-context", () => ({
  useActiveWorkspace: (): { id: string; role: string } => ({ id: workspaceId, role: "OWNER" }),
}));
vi.mock("../../components/studio-link", () => ({
  StudioLink: ({ children, href }: { children: ReactNode; href: string }): ReactNode =>
    createElement("a", { href }, children),
}));
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
describe("serverless progress in the mounted run screen", () => {
  it("keeps quiet polling lightweight, renews playback links and stops after lost access", async () => {
    vi.useFakeTimers();
    vi.stubEnv("NEXT_PUBLIC_REELFURNACE_PROGRESS_POLLING", "1");
    const data = detail();
    let probes = 0;
    let details = 0;
    let allowed = true;
    let revision = 1;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/progress?")) {
          probes++;
          return allowed
            ? Response.json({ revision, quiet: true })
            : new Response(null, { status: 403 });
        }
        if (url.includes(`/runs/${runId}?`)) details++;
        return Response.json(data);
      }),
    );
    await act(async () => root.render(createElement(RunScreen, { id: runId })));
    const initial = details;
    expect(initial).toBeGreaterThan(0);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(probes).toBe(2);
    expect(details).toBe(initial);
    revision++;
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(details).toBe(initial + 1);
    await act(async () => vi.advanceTimersByTimeAsync(210_000));
    expect(details).toBe(initial + 1);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(details).toBe(initial + 2);
    allowed = false;
    const beforeRevocation = probes;
    await act(async () => vi.advanceTimersByTimeAsync(90_000));
    expect(probes).toBe(beforeRevocation + 1);
    expect(details).toBe(initial + 2);
    expect(host.textContent).toContain("Live updates unavailable");
  });
});
