// @vitest-environment jsdom
import { act, createElement } from "react";
import { expect, it, vi } from "vitest";
import { WorkspaceProvider } from "../../components/studio-workspace-context";
import { BriefClient } from "./client";
import { ProviderSettings } from "./settings";
import { fixtureModels, workspaceId } from "./setup.fixture";
import { change, container, render, root, stub, submit } from "./screens-harness.fixture";

const selector = 'section[aria-labelledby="provider-models-heading"]';
const modelPath = `/api/v1/workspaces/${workspaceId}/providers/models`;
function modelPanel(): HTMLElement {
  return container.querySelector<HTMLElement>(selector)!;
}
function button(text: string): HTMLButtonElement {
  return Array.from(modelPanel().querySelectorAll<HTMLButtonElement>("button")).find(
    (item) => item.textContent === text,
  )!;
}

it("loads all six choices and saves only a workspace-scoped, CSRF-protected selection", async () => {
  const writes: RequestInit[] = [];
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url) === modelPath && init?.method === "PUT") {
      writes.push(init);
      return Response.json({ ...fixtureModels, selected: JSON.parse(String(init.body)) });
    }
    return stub.fetch(url, init);
  });
  document.cookie = "reelforge_csrf=test-csrf; path=/";
  try {
    await render(createElement(ProviderSettings));
    expect(modelPanel().querySelectorAll("select")).toHaveLength(6);
    expect(modelPanel().textContent).toContain("Only validated models");
    expect(button("Save models").disabled).toBe(true);
    expect(modelPanel().querySelector<HTMLSelectElement>("#provider-model-image")?.disabled).toBe(
      true,
    );
    await change("#provider-model-video", "fixture-video-alternate");
    expect(button("Save models").disabled).toBe(false);
    await submit(`${selector} form`);
    expect(stub.calls).toContainEqual({ path: "/api/v1/auth/csrf", method: "GET" });
    expect(writes).toHaveLength(1);
    expect(new Headers(writes[0]?.headers).get("X-CSRF-Token")).toBe("test-csrf");
    expect(JSON.parse(String(writes[0]?.body))).toEqual({
      ...fixtureModels.defaults,
      video: "fixture-video-alternate",
    });
    expect(modelPanel().textContent).toContain("Model choices saved for new runs.");
    expect(button("Save models").disabled).toBe(true);
    await act(async () => button("Use defaults").click());
    expect(modelPanel().querySelector<HTMLSelectElement>("#provider-model-video")?.value).toBe(
      fixtureModels.defaults.video,
    );
    expect(writes).toHaveLength(1);
    expect(button("Save models").disabled).toBe(false);
    await submit(`${selector} form`);
    expect(JSON.parse(String(writes[1]?.body))).toEqual(fixtureModels.defaults);
  } finally {
    document.cookie = "reelforge_csrf=; Max-Age=0; path=/";
  }
});

it.each(["EDITOR", "VIEWER"] as const)(
  "shows choices without write controls for %s",
  async (role) => {
    await act(async () =>
      root.render(
        createElement(WorkspaceProvider, {
          workspace: { id: workspaceId, name: "Science", role },
          children: createElement(ProviderSettings),
        }),
      ),
    );
    expect(modelPanel().textContent).toContain("Only workspace owners can change these models.");
    expect(modelPanel().textContent).toContain(fixtureModels.selected.xaiVideo);
    expect(modelPanel().querySelectorAll("form,select,button")).toHaveLength(0);
    expect(stub.calls).toContainEqual({ path: modelPath, method: "GET" });
    expect(stub.calls.every(({ method }) => method === "GET")).toBe(true);
  },
);

it("offers to retry an unavailable load and preserves a draft after a save rejection", async () => {
  let failRead = true;
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url) === modelPath && (failRead || init?.method === "PUT"))
      return Promise.resolve(Response.json({ message: "private detail" }, { status: 503 }));
    return stub.fetch(url, init);
  });
  await render(createElement(ProviderSettings));
  expect(modelPanel().textContent).toContain("Provider model settings are unavailable.");
  expect(modelPanel().querySelector("form")).toBeNull();
  failRead = false;
  await act(async () => button("Retry loading models").click());
  await change("#provider-model-video", "fixture-video-alternate");
  await submit(`${selector} form`);
  expect(modelPanel().textContent).toContain("Your edits are still here");
  expect(modelPanel().textContent).not.toContain("private detail");
  expect(modelPanel().querySelector<HTMLSelectElement>("#provider-model-video")?.value).toBe(
    "fixture-video-alternate",
  );
  expect(button("Save models").disabled).toBe(false);
});

it("rejects missing purposes and choices the server does not offer", async () => {
  for (const data of [
    { ...fixtureModels, options: {} },
    { ...fixtureModels, needsRepair: "yes" },
    { ...fixtureModels, selected: { ...fixtureModels.selected, music: "unlisted" } },
    { ...fixtureModels, options: { ...fixtureModels.options, xaiVideo: [] } },
  ]) {
    const client = new BriefClient(workspaceId, async () => Response.json(data));
    await expect(client.models()).rejects.toThrow("Invalid model settings.");
  }
});

it("does not show a late model response from a previous workspace", async () => {
  const second = "22222222-2222-4222-8222-222222222222";
  const oldResponse = Promise.withResolvers<Response>();
  const oldSender = Promise.withResolvers<void>();
  const video = "fixture-other-workspace";
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url) === modelPath) {
      oldSender.resolve();
      return oldResponse.promise;
    }
    if (String(url) === `/api/v1/workspaces/${second}/providers/models`)
      return Promise.resolve(
        Response.json({
          ...fixtureModels,
          selected: { ...fixtureModels.selected, video },
          defaults: { ...fixtureModels.defaults, video },
          options: { ...fixtureModels.options, video: [video] },
        }),
      );
    return stub.fetch(url, init);
  });
  const switchWorkspace = (id: string): Promise<void> =>
    act(async () =>
      root.render(
        createElement(WorkspaceProvider, {
          workspace: { id, name: "Science", role: "OWNER" },
          children: createElement(ProviderSettings),
        }),
      ),
    );
  await switchWorkspace(workspaceId);
  await oldSender.promise;
  await switchWorkspace(second);
  expect(modelPanel().textContent).toContain(video);
  await act(async () => oldResponse.resolve(Response.json(fixtureModels)));
  expect(modelPanel().querySelector<HTMLSelectElement>("#provider-model-video")?.value).toBe(video);
});

it("lets the owner repair unsupported settings by saving the displayed defaults", async () => {
  const submitted: unknown[] = [];
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url) !== modelPath) return stub.fetch(url, init);
    if (init?.method === "PUT") {
      submitted.push(JSON.parse(String(init.body)));
      return Promise.resolve(Response.json(fixtureModels));
    }
    return Promise.resolve(Response.json({ ...fixtureModels, needsRepair: true }));
  });
  await render(createElement(ProviderSettings));
  expect(modelPanel().textContent).toContain("Saved models are no longer supported");
  expect(button("Save models").disabled).toBe(false);
  await submit(`${selector} form`);
  expect(submitted).toEqual([fixtureModels.defaults]);
  expect(modelPanel().textContent).not.toContain("Saved models are no longer supported");
  expect(button("Save models").disabled).toBe(true);
});
