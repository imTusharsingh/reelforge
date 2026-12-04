// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { detail, runId, workspaceId } from "../timeline/timeline.fixture";
import { PublishingPackageRecheck } from "./publishing-package-recheck";

it("only offers a recheck for editable blocked runs and calls the dry-run retry API", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const data = detail();
  data.run.state = "SCHEDULED";
  data.run.pauseReason = "PUBLISHING_PACKAGE_INVALID";
  const refresh = vi.fn();
  const fetcher = vi.fn(async (): Promise<Response> => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetcher);
  const render = (editable: boolean): Promise<void> =>
    act(async () =>
      root.render(
        createElement(PublishingPackageRecheck, { run: data.run, workspaceId, editable, refresh }),
      ),
    );
  try {
    await render(false);
    expect(host.querySelector("button")).toBeNull();

    await render(true);
    const button = host.querySelector("button");
    expect(button?.textContent).toBe("Recheck publishing package");
    await act(async () => button!.click());
    expect(fetcher).toHaveBeenNthCalledWith(1, "/api/v1/auth/csrf", expect.anything());
    expect(fetcher).toHaveBeenNthCalledWith(
      2,
      `/api/v1/workspaces/${workspaceId}/publishing/automation/${runId}/retry`,
      expect.objectContaining({ method: "POST" }),
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledOnce();

    data.run.pauseReason = null;
    await render(true);
    expect(host.querySelector("button")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
