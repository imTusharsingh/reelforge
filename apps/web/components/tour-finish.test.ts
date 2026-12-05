// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { brief, channelId, workspaceId } from "../features/brief/setup.fixture";
import { TourFinish } from "./tour-finish";

const channel = { id: channelId, workspaceId, name: "Science", status: "ACTIVE" };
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

async function render(editable = true, enabled = true): Promise<void> {
  await act(async () =>
    root.render(createElement(TourFinish, { workspaceId, editable, enabled, onNavigate: vi.fn() })),
  );
}

it.each([
  { result: [], briefs: [], href: "/onboarding", label: "Set up a channel", reads: 1 },
  {
    result: [{ ...channel, status: "ARCHIVED" }],
    briefs: [],
    href: "/onboarding",
    label: "Set up a channel",
    reads: 1,
  },
  {
    result: [channel],
    briefs: [],
    href: "/settings/channel",
    label: "Open Channel Briefs",
    reads: 2,
  },
  { result: [channel], briefs: [brief], href: "/#new-short", label: "Go to New Short", reads: 2 },
])(
  "offers $label based on read-only workspace checks",
  async ({ result, briefs, href, label, reads }) => {
    const fetcher = vi.fn<(path: string, options: RequestInit) => Promise<Response>>(async (path) =>
      Response.json(path.endsWith("/briefs") ? briefs : result),
    );
    vi.stubGlobal("fetch", fetcher);
    await render();
    const action = host.querySelector("a");
    expect(action?.getAttribute("href")).toBe(href);
    expect(action?.textContent).toBe(label);
    expect(fetcher).toHaveBeenCalledTimes(reads);
    for (const [path, options] of fetcher.mock.calls) {
      expect(path).toContain(`/workspaces/${workspaceId}/channels`);
      expect(options.method).toBe("GET");
    }
  },
);

it.each(["channels", "briefs"])(
  "does not assume setup is missing when %s cannot be read",
  async (failed) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string): Promise<Response> =>
        path.endsWith(failed) ? new Response(null, { status: 503 }) : Response.json([channel]),
      ),
    );
    await render();
    expect(host.textContent).toContain("Channel setup couldn’t be checked");
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/");
  },
);

it("offers viewers a shortcut to Studio without checking channels or suggesting edits", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  await render(false);
  expect(host.querySelector("a")?.getAttribute("href")).toBe("/");
  expect(host.textContent).toContain("Back to Studio");
  expect(fetcher).not.toHaveBeenCalled();
});
