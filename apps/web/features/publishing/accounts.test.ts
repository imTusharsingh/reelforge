// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceProvider } from "../../components/studio-workspace-context";
import { NotificationProvider } from "../../components/ui/notifications";
import { Accounts } from "./accounts";
import { accountId, accounts, workspaceId } from "./fixtures.fixture";
import { PublishingScope } from "./session";

vi.mock("next/navigation", () => ({ usePathname: (): string => "/publishing/accounts" }));

let host: HTMLDivElement, root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.stubGlobal("HTMLDialogElement", window.HTMLDialogElement);
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement): void {
        this.setAttribute("open", "");
      },
    },
    close: {
      configurable: true,
      value(this: HTMLDialogElement): void {
        this.removeAttribute("open");
      },
    },
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  sessionStorage.clear();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function click(name: string): Promise<void> {
  const button = Array.from(host.querySelectorAll("button")).find(
    (row) => row.textContent === name,
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

async function mount(): Promise<void> {
  await act(async () =>
    root.render(
      createElement(NotificationProvider, {
        children: createElement(WorkspaceProvider, {
          workspace: { id: workspaceId, name: "Studio", role: "OWNER" },
          children: createElement(PublishingScope, { children: createElement(Accounts) }),
        }),
      }),
    ),
  );
}

it.each(["stale", "reconnected"] as const)(
  "retries only the reads after a confirmed disconnect and handles a %s response",
  async (reloaded) => {
    const account = accounts[0]!;
    const refreshing = Promise.withResolvers<Response>();
    let reads = 0;
    let writes = 0;
    const fetcher = vi.fn(async (url: string, request: RequestInit): Promise<Response> => {
      if (url.endsWith(`/social-accounts/${accountId}/revoke`) && request.method === "POST") {
        writes++;
        return Response.json({ ...account, status: "REVOKED", health: "AUTH_REQUIRED" });
      }
      if (url.endsWith("/social-accounts")) {
        reads++;
        if (reads === 2) return refreshing.promise;
        if (reads === 3 && reloaded === "reconnected")
          return Response.json([{ ...account, connectedAt: "2026-11-14T10:00:00.000Z" }]);
        // A stale CONNECTED row must not reappear after a confirmed revoke.
        return Response.json(accounts);
      }
      return Response.json([]);
    });
    vi.stubGlobal("fetch", fetcher);
    await mount();
    expect(host.textContent).toContain("Fixture YouTube");
    await click("Disconnect");
    expect(host.querySelector("dialog")?.open).toBe(true);
    await click("Disconnect YouTube");
    expect(host.textContent).not.toContain("Fixture YouTube");
    await act(async () =>
      refreshing.resolve(Response.json({ message: "offline" }, { status: 503 })),
    );
    expect(host.textContent).toContain("Account disconnected.");
    expect(host.textContent).toContain("Account lists could not be refreshed.");
    expect(host.textContent).not.toContain("Account action failed");

    await click("Retry list refresh");
    expect(writes).toBe(1);
    expect(reads).toBe(3);
    expect(host.textContent).toContain("Account lists refreshed.");
    if (reloaded === "reconnected") expect(host.textContent).toContain("Fixture YouTube");
    else expect(host.textContent).not.toContain("Fixture YouTube");
  },
);

it("does not hide or report a disconnect when the mutation has not been confirmed", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string): Promise<Response> => {
      if (url.endsWith("/revoke")) return Response.json(accounts[0]);
      if (url.endsWith("/social-accounts")) return Response.json(accounts);
      return Response.json([]);
    }),
  );
  await mount();
  await click("Disconnect");
  expect(host.querySelector("dialog")?.open).toBe(true);
  await click("Disconnect YouTube");
  expect(host.textContent).toContain("Fixture YouTube");
  expect(host.textContent).toContain("Account action failed");
  expect(host.textContent).toContain("Previous account action may still be pending");
  expect(host.textContent).not.toContain("Account disconnected.");
});

it.each([
  {
    studio: "DRY_RUN",
    legacy: "DRY_RUN",
    studioCopy: "Scheduled Shorts are simulated. Nothing is uploaded to YouTube.",
    legacyCopy: "Dry run only",
  },
  {
    studio: "UNAVAILABLE",
    legacy: "LIVE",
    studioCopy: "You can export Shorts. Live uploads from Studio are unavailable.",
    legacyCopy: "Live upload configured",
  },
  {
    studio: undefined,
    legacy: undefined,
    studioCopy: "You can export Shorts. Live uploads from Studio are unavailable.",
    legacyCopy: "Mode not reported",
  },
])(
  "separates a healthy connection, Studio mode and legacy mode ($legacy)",
  async ({ studio, legacy, studioCopy, legacyCopy }) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string): Promise<Response> => {
        if (url.endsWith("/social-accounts")) return Response.json(accounts);
        if (url.endsWith("/publishing/platforms"))
          return Response.json([
            {
              platform: "YOUTUBE",
              connectable: true,
              publishable: true,
              reasonCode: null,
              studioShortsMode: studio,
              legacyUploadMode: legacy,
            },
          ]);
        return Response.json([]);
      }),
    );
    await mount();
    expect(host.textContent).toContain("Fixture YouTube");
    expect(host.querySelector(".rf-badge--success")?.textContent).toBe("Connected");
    expect(host.textContent).not.toMatch(/HEALTHY| · CONNECTED|A healthy connection/);
    expect(host.textContent).toContain(studioCopy);
    expect(host.textContent).toContain(`Legacy render uploads: ${legacyCopy}`);
    expect(host.textContent).not.toContain("publishable");
  },
);

it("preserves the connection when the themed disconnect confirmation is dismissed", async () => {
  const fetcher = vi.fn(async (url: string): Promise<Response> =>
    Response.json(url.endsWith("/social-accounts") ? accounts : []),
  );
  vi.stubGlobal("fetch", fetcher);
  await mount();
  await click("Disconnect");
  expect(host.querySelector("dialog")?.open).toBe(true);
  await click("Keep connected");
  expect(host.querySelector("dialog")?.open).toBe(false);
  expect(host.textContent).toContain("Fixture YouTube");
  expect(fetcher.mock.calls.some(([url]) => url.endsWith("/revoke"))).toBe(false);
});

it("leads with reconnect for a channel that has lost authorization", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string): Promise<Response> => {
      if (url.endsWith("/social-accounts"))
        return Response.json([
          { ...accounts[0], status: "REAUTH_REQUIRED", health: "AUTH_REQUIRED" },
        ]);
      if (url.endsWith("/publishing/platforms"))
        return Response.json([
          { platform: "YOUTUBE", connectable: true, publishable: false, reasonCode: null },
        ]);
      if (url.endsWith("/channels"))
        return Response.json([
          {
            id: accounts[0]?.channelId,
            workspaceId,
            name: "Fixture ReelForge Channel",
            status: "ACTIVE",
          },
        ]);
      return Response.json([]);
    }),
  );
  await mount();
  expect(host.textContent).toContain("Linked to Fixture ReelForge Channel in ReelFurnace");
  expect(host.querySelector(".rf-badge--warning")?.textContent).toBe("Reconnect needed");
  const reconnect = Array.from(host.querySelectorAll("button")).find(
    (button) => button.textContent === "Reconnect YouTube",
  );
  expect(reconnect?.disabled).toBe(false);
  expect(reconnect?.closest("details")).toBeNull();
});

it("offers a read-only retry on initial load failure instead of claiming there are no connections", async () => {
  let attemptedAccounts = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, request: RequestInit): Promise<Response> => {
      expect(request.method).toBe("GET");
      if (url.endsWith("/social-accounts")) {
        if (attemptedAccounts++ === 0) return Response.json({}, { status: 503 });
        return Response.json(accounts);
      }
      return Response.json([]);
    }),
  );
  await mount();
  expect(host.textContent).toContain("Couldn’t load your YouTube connections.");
  expect(host.textContent).not.toMatch(/No YouTube channels|not configured|isn’t available/);
  await click("Retry loading connections");
  expect(host.textContent).toContain("Fixture YouTube");
  expect(host.textContent).not.toContain("Couldn’t load your YouTube connections.");
  expect(attemptedAccounts).toBe(2);
});

it("makes an expired OAuth return actionable without printing its raw code", async () => {
  const previous = window.location.href;
  window.history.replaceState(null, "", "?oauthError=STATE_EXPIRED");
  try {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (): Promise<Response> => Response.json([])),
    );
    await mount();
    expect(host.textContent).toContain(
      "This connection request expired. Start a new connection from this page.",
    );
    expect(host.textContent).not.toContain("STATE_EXPIRED");
  } finally {
    window.history.replaceState(null, "", previous);
  }
});

it.each([
  ["Check connection", "health", "Checking connection…"],
  ["Refresh channel details", "refresh", "Refreshing channel details…"],
])("shows progress only on the clicked card action: %s", async (label, operation, progress) => {
  const request = Promise.withResolvers<Response>();
  const second = {
    ...accounts[0]!,
    id: "20000000-0000-4000-8000-000000000099",
    remoteAccountId: "second-fixture-account",
    displayName: "Second channel",
  };
  const fetcher = vi.fn(async (url: string): Promise<Response> => {
    if (url.endsWith(`/social-accounts/${accountId}/${operation}`)) return request.promise;
    if (url.endsWith("/social-accounts")) return Response.json([...accounts, second]);
    if (url.endsWith("/publishing/platforms"))
      return Response.json([
        { platform: "YOUTUBE", connectable: true, publishable: false, reasonCode: null },
      ]);
    return Response.json([]);
  });
  vi.stubGlobal("fetch", fetcher);
  await mount();
  await click(label);
  const busy = host.querySelectorAll('button[aria-busy="true"]');
  expect(busy).toHaveLength(1);
  expect(busy[0]?.textContent).toBe(progress);
  expect(busy[0]?.closest("li")?.querySelector("h3")?.textContent).toBe("Fixture YouTube");
  const continueButton = host.querySelector<HTMLButtonElement>(
    "#youtube-connect-title ~ form button",
  );
  expect(continueButton?.textContent).toBe("Continue to YouTube");
  const other = Array.from(host.querySelectorAll("li button")).find(
    (button) =>
      button.textContent === label && button.closest("li")?.textContent?.includes("Second channel"),
  ) as HTMLButtonElement;
  expect(other.disabled).toBe(true);
  await act(async () => other.click());
  expect(fetcher.mock.calls.filter(([url]) => url.endsWith(`/${operation}`))).toHaveLength(1);
  expect(fetcher.mock.calls.some(([url]) => url.endsWith("/connect"))).toBe(false);
  await act(async () => request.resolve(Response.json({})));
  expect(host.querySelector('button[aria-busy="true"]')).toBeNull();
  expect(other.disabled).toBe(false);
});
