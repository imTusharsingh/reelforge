// @vitest-environment jsdom
import { act, createElement } from "react";
import { expect, it, vi } from "vitest";
import { Onboarding } from "./onboarding";
import { workspaceId } from "./setup.fixture";
import { change, container, render, stub, submit } from "./screens-harness.fixture";

const workspace = { id: workspaceId, name: "My Studio", role: "OWNER" as const };

async function toConfirm(): Promise<void> {
  await change("#setup-channel-name", "ReelForge Testing");
  await change("#setup-niche", "What If?");
  await change("#setup-audience", "Curious adults");
  await submit();
  await submit();
}

function setupButton(action: "create" | "queue"): HTMLButtonElement {
  const selector = action === "create" ? ":not([value])" : '[value="queue"]';
  return container.querySelector<HTMLButtonElement>(`button[type="submit"]${selector}`)!;
}

it("requires a name separately and keeps the topic out of both resource names", async () => {
  const names: unknown[] = [];
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    if (/\/(workspaces|channels)$/.test(String(url)) && init?.method === "POST")
      names.push(JSON.parse(String(init.body)));
    return stub.fetch(url, init);
  });
  await render(createElement(Onboarding));
  await change("#setup-niche", "What If?");
  await change("#setup-audience", "Curious adults");
  await submit();
  expect(container.querySelector("#setup-channel-name")?.getAttribute("aria-invalid")).toBe("true");
  expect(container.textContent).toContain("Enter a channel name");
  expect(names).toEqual([]);

  await toConfirm();
  expect(container.textContent).toContain("Channel name: ReelForge Testing");
  expect(container.textContent).toContain("Niche or topic: What If?");
  await act(async () => setupButton("create").click());
  expect(names).toEqual([
    { name: "ReelForge Testing" },
    expect.objectContaining({ name: "ReelForge Testing" }),
  ]);
  expect(stub.versions[0]).toMatchObject({ niche: "What If?", topic: "What If?" });
});

it("restores an old draft with its existing name rather than discarding its Confirm step", async () => {
  history.replaceState(
    {
      briefWizard: { scope: workspaceId, input: { niche: "Old setup name", audience: "Adults" } },
    },
    "",
    "/onboarding?step=confirm",
  );
  await render(createElement(Onboarding, { workspace }));
  expect(container.querySelector('[aria-current="step"]')?.textContent).toBe("Confirm");
  expect(container.textContent).toContain("Channel name: Old setup name");
  expect(container.textContent).toContain("Niche or topic: Old setup name");
});

it.each([
  ["create", "Creating channel…", "queue", "Create channel and start first Short"],
  ["queue", "Starting first Short…", "create", "Create channel"],
] as const)(
  "shows progress on only the selected %s action",
  async (action, pending, other, idle) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith("/channels") && init?.method === "POST") {
        entered.resolve();
        await release.promise;
      }
      return stub.fetch(url, init);
    });
    await render(createElement(Onboarding, { workspace }));
    await toConfirm();
    await act(async () => {
      setupButton(action).click();
      await entered.promise;
    });
    expect(setupButton(action).textContent).toBe(pending);
    expect(setupButton(action).getAttribute("aria-busy")).toBe("true");
    expect(setupButton(other).textContent).toBe(idle);
    expect(setupButton(other).hasAttribute("aria-busy")).toBe(false);
    expect(setupButton(other).disabled).toBe(true);
    await act(async () => release.resolve());
  },
);
