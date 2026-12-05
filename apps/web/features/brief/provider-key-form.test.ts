// @vitest-environment jsdom
import { act, createElement, type JSX } from "react";
import { expect, it, vi } from "vitest";
import { WorkspaceProvider, useActiveWorkspace } from "../../components/studio-workspace-context";
import { useGenerationKeys } from "../../components/studio-resources";
import { ProviderSettings } from "./settings";
import { change, container, render, root, stub, submit } from "./screens-harness.fixture";
import { geminiFixtureKey, setupStub, workspaceId, xaiFixtureKey } from "./setup.fixture";

function Ready(): JSX.Element {
  const keys = useGenerationKeys(useActiveWorkspace().id);
  return createElement("output", null, keys.ready ? "Generation ready" : "Generation blocked");
}

function button(label: string, parent: ParentNode = container): HTMLButtonElement {
  return [...parent.querySelectorAll("button")].find((el) => el.textContent?.trim() === label)!;
}

function hintReadCount(): number {
  return stub.calls.filter(
    ({ method, path }) => method === "GET" && path.endsWith("/providers/keys?hints=1"),
  ).length;
}

it("shares one readiness lookup and refreshes all consumers after a save", async () => {
  stub.keys.gemini = false;
  await render([
    createElement(Ready, { key: "ready" }),
    createElement(ProviderSettings, { key: "settings" }),
  ]);
  expect(container.querySelector("output")?.textContent).toBe("Generation blocked");
  expect(hintReadCount()).toBe(1);
  await change("#key-gemini", geminiFixtureKey);
  await submit('section[aria-labelledby="provider-gemini"] form');
  expect(hintReadCount()).toBe(2);
  expect(container.querySelector("output")?.textContent).toBe("Generation ready");
});

it("keeps a saved key masked and writes only after themed replacement confirmation", async () => {
  stub.keys.gemini = true;
  stub.keys.keyLast4 = { gemini: "a1b2" };
  await render(createElement(ProviderSettings));
  const card = container.querySelector('section[aria-labelledby="provider-gemini"]')!;
  const input = card.querySelector("input")!;
  const dialog = card.querySelector("dialog")!;
  Object.defineProperties(dialog, {
    showModal: { value: () => dialog.setAttribute("open", "") },
    close: { value: () => dialog.removeAttribute("open") },
  });
  const nativeConfirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const writes = (): typeof stub.calls => stub.calls.filter(({ method }) => method === "PUT");

  const badge = card.querySelector('[role="status"]')!;
  expect(badge.textContent === "Configured ••••a1b2 key ending in a1b2").toBe(true);
  const mask = badge.querySelector('[aria-hidden="true"]');
  expect(mask?.textContent === " ••••a1b2").toBe(true);
  const accessibleBadge = badge.cloneNode(true) as HTMLElement;
  accessibleBadge.querySelector('[aria-hidden="true"]')?.remove();
  expect(accessibleBadge.textContent === "Configured key ending in a1b2").toBe(true);
  expect(input.placeholder).toContain("Saved key");
  expect(input.value === "").toBe(true);
  const replacement = "AIza" + "mR4".repeat(12);
  await change("#key-gemini", replacement);
  await act(async () => button("Show key", card).click());
  expect(input.type).toBe("text");
  await act(async () => button("Hide key", card).click());
  expect(input.type).toBe("password");

  await submit('section[aria-labelledby="provider-gemini"] form');
  expect(dialog.open).toBe(true);
  expect(writes()).toHaveLength(0);
  await act(async () => button("Cancel", dialog).click());
  expect(dialog.open).toBe(false);
  expect(writes()).toHaveLength(0);

  await submit('section[aria-labelledby="provider-gemini"] form');
  await act(async () => button("Confirm replacement", dialog).click());
  expect(writes()).toHaveLength(1);
  expect(nativeConfirm).not.toHaveBeenCalled();
  expect(dialog.open).toBe(false);
  expect(input.value === "").toBe(true);
  expect(input.placeholder).toContain("Saved key");
  const suffix = replacement.slice(-4);
  expect(badge.textContent === `Configured ••••${suffix} key ending in ${suffix}`).toBe(true);
  expect(container.innerHTML.includes(replacement)).toBe(false);
  nativeConfirm.mockRestore();
});

it("keeps the saved hint visible when a replacement is rejected", async () => {
  stub.keys.gemini = true;
  stub.keys.keyLast4 = { gemini: "a1b2" };
  await render(createElement(ProviderSettings));
  const card = container.querySelector('section[aria-labelledby="provider-gemini"]')!;
  const dialog = card.querySelector("dialog")!;
  Object.defineProperties(dialog, {
    showModal: { value: () => dialog.setAttribute("open", "") },
    close: { value: () => dialog.removeAttribute("open") },
  });

  const invalidKey = xaiFixtureKey;
  await change("#key-gemini", invalidKey);
  await submit('section[aria-labelledby="provider-gemini"] form');
  await act(async () => button("Confirm replacement", dialog).click());
  expect(
    card.querySelector('[role="alert"]')?.textContent?.includes("Enter a valid provider key."),
  ).toBe(true);

  // Remount to verify the displayed hint comes from a fresh status read.
  const readsBeforeRemount = hintReadCount();
  await act(async () => root.render(null));
  await render(createElement(ProviderSettings));
  expect(hintReadCount()).toBe(readsBeforeRemount + 1);
  const badge = container.querySelector(
    'section[aria-labelledby="provider-gemini"] [role="status"]',
  );
  expect(badge?.textContent === "Configured ••••a1b2 key ending in a1b2").toBe(true);
  expect(container.innerHTML.includes(invalidKey)).toBe(false);
});

it("rejects malformed bodies and invalid provider keys without changing saved status", async () => {
  const fixture = setupStub();
  fixture.keys = { gemini: true, xai: false, keyLast4: { gemini: "a1b2" }, unreadable: ["xai"] };
  const before = JSON.stringify(fixture.keys);
  const path = `/api/v1/workspaces/${workspaceId}/providers/gemini/key`;
  const tooShort = "AIza" + "a";
  const invalidBodies = [
    undefined,
    "{",
    "null",
    "{}",
    JSON.stringify({ key: 42 }),
    JSON.stringify({ key: "" }),
    JSON.stringify({ key: tooShort }),
    JSON.stringify({ key: xaiFixtureKey }),
  ];
  for (const body of invalidBodies) {
    const response = await fixture.fetch(path, { method: "PUT", body: body ?? null });
    expect(response.status).toBe(400);
    expect(JSON.stringify(fixture.keys) === before).toBe(true);
  }
});

it("ignores a late readiness result from the previously selected workspace", async () => {
  const earlier = Promise.withResolvers<Response>();
  const nextWorkspaceId = "00000000-0000-4000-8000-000000000055";
  vi.stubGlobal("fetch", (url: string): Promise<Response> =>
    url.includes(workspaceId)
      ? earlier.promise
      : Promise.resolve(Response.json({ gemini: false, xai: false })),
  );
  await render(createElement(Ready));
  await act(async () =>
    root.render(
      createElement(WorkspaceProvider, {
        workspace: { id: nextWorkspaceId, name: "Another workspace", role: "OWNER" },
        children: createElement(Ready),
      }),
    ),
  );
  expect(container.querySelector("output")?.textContent).toBe("Generation blocked");
  await act(async () => earlier.resolve(Response.json({ gemini: true, xai: true })));
  expect(container.querySelector("output")?.textContent).toBe("Generation blocked");
});

it("warns about an unreadable saved key and blocks generation", async () => {
  vi.stubGlobal("fetch", (url: string, init?: RequestInit): Promise<Response> =>
    url.endsWith("/providers/keys?hints=1")
      ? Promise.resolve(Response.json({ gemini: false, xai: false, unreadable: ["gemini"] }))
      : stub.fetch(url, init),
  );
  await render([
    createElement(Ready, { key: "ready" }),
    createElement(ProviderSettings, { key: "settings" }),
  ]);
  expect(container.querySelector("output")?.textContent).toBe("Generation blocked");
  expect(container.textContent).toContain("Saved key unreadable");
  expect(container.textContent).not.toContain("••••");
  expect(container.querySelector<HTMLInputElement>("#key-gemini")?.placeholder).toContain(
    "Saved key",
  );
});
