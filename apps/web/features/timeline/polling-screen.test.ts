// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunScreen } from "./run-screen";
import { detail, FakeEventSource, runId, workspaceId } from "./timeline.fixture";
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
  FakeEventSource.instances = [];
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

describe("render recovery in the mounted run screen", () => {
  it("offers normal resume only for a recoverable render budget hold", async () => {
    const data = detail();
    data.run.state = "ASSEMBLING";
    vi.stubGlobal("EventSource", FakeEventSource);
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(data));
    vi.stubGlobal("fetch", fetcher);
    await act(async () => root.render(createElement(RunScreen, { id: runId })));
    const assembly: (typeof data.steps)[number] = {
      id: "3fc1aa5f-0000-4000-8000-000000000001",
      key: "ASSEMBLING",
      attempt: 1,
      state: "RUNNING",
      costMinor: null,
      providerId: null,
      input: null,
      output: null,
    };
    data.steps.push(assembly);
    data.run.pauseReason = "ASSEMBLY_BUDGET_OVERRUN";
    await act(async () => FakeEventSource.instances[0]!.emit("assembly_budget_hold", 7));
    expect(host.textContent).toContain("Budget hold");
    expect(host.textContent).toContain("Saved work is kept");
    expect(host.textContent).not.toContain("Start replacement render");
    const resume = (): HTMLButtonElement | undefined =>
      [...host.querySelectorAll("button")].find((button) => button.textContent === "Resume run");
    await act(async () => resume()!.click());
    expect(fetcher.mock.calls.some(([url]) => url.includes(`/runs/${runId}/resume`))).toBe(true);
    assembly.state = "FAILED";
    await act(async () => FakeEventSource.instances[0]!.emit("assembly_local_failure", 8));
    expect(resume()).toBeUndefined();
  });

  it("labels a media hold correctly and resumes through the normal capped run path after consent", async () => {
    const data = { ...detail(), pinnedHardCapMinor: 500 };
    data.run.state = "PAUSED_BUDGET";
    data.run.pauseReason = "MEDIA_TOOL_UNAVAILABLE";
    vi.stubGlobal("EventSource", FakeEventSource);
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(data));
    vi.stubGlobal("fetch", fetcher);
    await act(async () => root.render(createElement(RunScreen, { id: runId })));
    expect(host.textContent).toContain("Paused for media check");
    expect(host.textContent).not.toMatch(/Paused (for )?budget/i);
    expect(host.textContent).toContain("$5.00 cap");
    const button = [...host.querySelectorAll("button")].find(
      (item) => item.textContent === "Resume run",
    )!;
    expect(button.disabled).toBe(true);
    expect(fetcher.mock.calls.some(([url]) => url.includes(`/runs/${runId}/resume`))).toBe(false);
    await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await act(async () => button.click());
    const calls = fetcher.mock.calls.filter(([url]) => url.includes(`/runs/${runId}/resume`));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1]?.body ?? "{}").toBe("{}");
  });

  it("shows the original render check immediately when the named event arrives", async () => {
    const data = detail();
    data.run.state = "ASSEMBLING";
    vi.stubGlobal("EventSource", FakeEventSource);
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(data));
    vi.stubGlobal("fetch", fetcher);
    await act(async () => root.render(createElement(RunScreen, { id: runId })));
    expect(host.textContent).not.toContain("Check original render");

    const attemptId = "3fc1aa5f-0000-4000-8000-000000000002";
    data.steps.push({
      id: "3fc1aa5f-0000-4000-8000-000000000001",
      key: "ASSEMBLING",
      attempt: 1,
      state: "RUNNING",
      costMinor: null,
      providerId: null,
      input: { standaloneRender: { attemptId } },
      output: null,
    });
    data.run.pauseReason = "RENDER_RECONCILIATION_REQUIRED";
    await act(async () => FakeEventSource.instances[0]!.emit("render_reconciliation_required", 7));
    expect(host.textContent).toContain("Awaiting reconciliation");
    const button = (label: string): HTMLButtonElement | undefined =>
      [...host.querySelectorAll("button")].find((item) => item.textContent === label);
    const actionBody = (): unknown =>
      fetcher.mock.calls.findLast(([url]) => String(url).includes(`/runs/${runId}/resume`))?.[1]
        ?.body;
    await act(async () => button("Check original render")!.click());
    expect(actionBody()).toBe(JSON.stringify({ checkOriginalRender: true }));
    await act(async () => button("Retire stopped render")!.click());
    expect(actionBody()).toBe(JSON.stringify({ retireOriginalRender: attemptId }));

    data.run.pauseReason = "RENDER_SHUTDOWN_CONFIRMED";
    await act(async () => FakeEventSource.instances[0]!.emit("render_shutdown_confirmed", 8));
    expect(host.textContent).not.toContain("Check original render");
    await act(async () => button("Start replacement render")!.click());
    expect(actionBody()).toBe(JSON.stringify({ replaceStoppedRender: attemptId }));
    Object.assign(data, { canCheckStoppedRender: true });
    await act(async () => FakeEventSource.instances[0]!.emit("render_shutdown_confirmed", 9));
    await act(async () => button("Check original render")!.click());
    expect(actionBody()).toBe(JSON.stringify({ checkOriginalRender: true }));
  });
  it("explains an invalid saved assembly manifest in the run banner", async () => {
    const data = detail();
    data.run.state = "CRITIC";
    data.run.pauseReason = "ASSEMBLY_MANIFEST_INVALID";
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(data)),
    );
    await act(async () => root.render(createElement(RunScreen, { id: runId })));
    expect(host.querySelector(".rf-run-status-space")?.textContent).toContain(
      "The saved assembly manifest is missing or invalid.",
    );
    expect(host.textContent).not.toContain("ASSEMBLY_MANIFEST_INVALID");
  });
});
