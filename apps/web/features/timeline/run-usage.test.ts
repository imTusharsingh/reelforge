// @vitest-environment jsdom
import { act, createElement, StrictMode, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import UsagePage from "../../app/runs/usage/page";
import { detail, runId, workspaceId } from "./timeline.fixture";

vi.mock("../../components/studio-workspace-context", () => ({
  useActiveWorkspace: (): { id: string } => ({ id: workspaceId }),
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
  vi.unstubAllGlobals();
});

type Billing = { reservedMinor: number; committedMinor: number };
function usageFetch(
  billing: Billing | null,
): ReturnType<typeof vi.fn<(url: string) => Promise<Response>>> {
  const channelId = detail().run.channelId;
  const page = (id: string, title: string, index: number): Response =>
    Response.json({
      page: index,
      pageSize: 1,
      total: 2,
      runs: [{ id, state: "AWAITING_APPROVAL", title, availableMinor: 31, billing }],
    });
  const fetcher = vi.fn(async (url: string): Promise<Response> => {
    if (url.includes("/usage/budgets"))
      return Response.json([
        {
          effectiveBriefCaps: [
            { channelId, name: "Space", dailyLimitMinor: 400, monthlyLimitMinor: 3000 },
          ],
        },
      ]);
    if (!url.includes("/usage/runs?")) throw new Error(`Unexpected per-run request: ${url}`);
    return url.includes("page=2")
      ? page(crypto.randomUUID(), "An older Short", 2)
      : page(runId, "Why the Moon changes shape", 1);
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

function metrics(): Record<string, string> {
  return Object.fromEntries(
    [...host.querySelectorAll("dl div")].map((row) => [
      row.querySelector("dt")?.textContent ?? "",
      row.querySelector("dd")?.textContent ?? "",
    ]),
  );
}

it("shows a Short title, channel caps and the authoritative budget remaining beside billing", async () => {
  const fetcher = usageFetch({ reservedMinor: 40, committedMinor: 315 });
  await act(async () => root.render(createElement(UsagePage)));
  expect(host.querySelector(`a[href="/runs/${runId}"]`)?.textContent).toBe(
    "Why the Moon changes shape",
  );
  expect(fetcher.mock.calls.map(([url]) => url.replace(/workspaceId=.+$/u, ""))).toEqual([
    `/api/v1/workspaces/${workspaceId}/usage/budgets?`,
    `/api/v1/workspaces/${workspaceId}/usage/runs?page=1&`,
  ]);
  expect(metrics()).toEqual({
    "Daily cap": "$4.00",
    "Monthly cap": "$30.00",
    Spent: "$3.15",
    Held: "$0.40",
    Available: "$0.31",
  });
});

it("does not invent USD spend when billing is unavailable", async () => {
  usageFetch(null);
  await act(async () => root.render(createElement(UsagePage)));
  expect(host.textContent).toContain("Billing data unavailable.");
  expect(metrics()).toMatchObject({ Available: "$0.31" });
  expect(metrics()).not.toHaveProperty("Spent");
  expect(metrics()).not.toHaveProperty("Held");
});

it("requests only the selected page, retries failures and displays a recorded zero", async () => {
  const fetcher = usageFetch({ reservedMinor: 0, committedMinor: 0 });
  await act(async () => root.render(createElement(UsagePage)));
  expect(metrics()).toMatchObject({ Spent: "$0.00", Held: "$0.00" });
  fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const button = (name: string): HTMLButtonElement =>
    [...host.querySelectorAll("button")].find((value) => value.textContent === name)!;
  await act(async () => button("Older Shorts").click());
  expect(host.textContent).toContain("Showing the last loaded page.");
  expect(host.textContent).toContain("Why the Moon changes shape");
  await act(async () => button("Retry").click());
  expect(host.textContent).toContain("An older Short");
  expect(host.textContent).not.toContain("Why the Moon changes shape");
  expect(
    fetcher.mock.calls.map(([url]) => url).filter((url) => url.includes("/usage/runs?")),
  ).toHaveLength(3);
});

it("shares the in-flight page request when React replays effects", async () => {
  const fetcher = usageFetch(null);
  await act(async () => root.render(createElement(StrictMode, null, createElement(UsagePage))));
  expect(host.textContent).toContain("Why the Moon changes shape");
  expect(fetcher.mock.calls.filter(([url]) => url.includes("/usage/runs?"))).toHaveLength(1);
});
