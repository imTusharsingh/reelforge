// @vitest-environment jsdom
import { act, createElement, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { offerJourney } from "../lib/studio-journey";
import { registerDraft } from "./studio-navigation";
import { StudioTourProvider, StudioTourTrigger, useStudioTourOffer } from "./studio-tour";
import { placeTourCard } from "./tour-spotlight";

const navigation = vi.hoisted(() => ({ path: "/", push: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: (): string => navigation.path,
  useRouter: (): { push: typeof navigation.push } => ({ push: navigation.push }),
}));

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      public observe(): void {}
      public unobserve(): void {}
      public disconnect(): void {}
    },
  );
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement): void {
      this.setAttribute("open", "");
    },
  });
  navigation.path = "/";
  navigation.push.mockReset().mockImplementation((path: string) => {
    navigation.path = path;
  });
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Studio({ empty }: { empty: boolean }): JSX.Element | null {
  useStudioTourOffer(empty);
  return createElement(StudioTourTrigger);
}
async function render(workspaceId: string, empty = false, editable = true): Promise<void> {
  await act(async () =>
    root.render(
      createElement(StudioTourProvider, {
        key: workspaceId,
        workspaceId,
        editable,
        children: createElement(Studio, { empty }),
      }),
    ),
  );
}

async function click(name: string): Promise<void> {
  const button = [...host.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === name,
  )!;
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
}

it("offers the overlay once for a new workspace and allows reopening after Skip", async () => {
  await render("empty-studio", true);
  expect(host.querySelector("dialog[open] h2")?.textContent).toBe("Start in a workspace");
  await click("Skip tour");
  expect(localStorage.getItem("reelforge.studioJourney.v1:empty-studio")).toBe("dismissed");
  await act(async () => root.render(null));
  await render("empty-studio", true);
  expect(host.querySelector("dialog")).toBeNull();
  await click("Tour");
  expect(host.querySelector("dialog[open]")).not.toBeNull();
  await act(async () => {
    host.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true }));
  });
  expect(host.querySelector("dialog")).toBeNull();
});

it("starts after first setup even after a Short is queued, and follows the relevant routes", async () => {
  offerJourney("with-first-short");
  await render("with-first-short");
  for (let index = 0; index < 5; index++) await click("Next");
  expect(navigation.push.mock.calls.map(([path]) => path)).toEqual([
    "/settings/channel",
    "/",
    "/approvals",
    "/publishing",
  ]);
  expect(host.querySelector("h2")?.textContent).toBe("Check the publishing schedule");
  await click("Back");
  expect(navigation.path).toBe("/approvals");
  await click("Next");
  await click("Finish tour");
  expect(host.querySelector("dialog")).toBeNull();
});

it("leaves unsaved work in place when a viewer declines a tour navigation", async () => {
  await render("view-only", true, false);
  expect(host.querySelector("dialog")).toBeNull();
  await click("Tour");
  const discard = vi.fn();
  const unregister = registerDraft("fixture-draft", discard);
  vi.spyOn(window, "confirm").mockReturnValue(false);
  try {
    await click("Next");
    expect(navigation.push).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
    expect(host.querySelector("h2")?.textContent).toBe("Start in a workspace");
  } finally {
    unregister();
  }
});

it("docks the panel on narrow screens and uses space beside the spotlight on desktop", () => {
  const anchor = { left: 40, top: 70, width: 120, height: 44 };
  expect(placeTourCard(anchor, { width: 320, height: 640 }, 245)).toMatchObject({
    left: 14,
    bottom: 14,
    width: 292,
  });
  expect(placeTourCard(anchor, { width: 1366, height: 768 }, 245)).toMatchObject({
    left: 174,
    top: 70,
    width: 352,
  });
});
