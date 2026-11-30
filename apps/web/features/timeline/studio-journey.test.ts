// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { offerJourney } from "../../lib/studio-journey";
import { StudioJourney } from "./studio-journey";

vi.mock("../../components/studio-link", () => ({
  StudioLink: ({ children, href }: { children: ReactNode; href: string }): ReactNode =>
    createElement("a", { href }, children),
}));

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function render(workspaceId: string, empty: boolean, mayAutoOpen = true): Promise<void> {
  await act(async () =>
    root.render(
      createElement(StudioJourney, { key: workspaceId, workspaceId, mayAutoOpen, empty }),
    ),
  );
}
async function click(name: string): Promise<void> {
  const button = [...host.querySelectorAll("button")].find((item) => item.textContent === name)!;
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
}

it("opens for an empty workspace, saves Skip across remounts, and allows a manual restart", async () => {
  await render("first", true);
  expect(host.querySelector('[aria-current="step"]')?.textContent).toContain("Set up");
  await click("Next");
  expect(host.textContent).toContain("generation can use paid provider credits");
  await click("Back");
  expect(host.textContent).toContain("Step 1 of 5");
  await click("Skip guide");
  expect(localStorage.getItem("reelforge.studioJourney.v1:first")).toBe("dismissed");
  expect(document.activeElement?.textContent).toBe("Getting started guide");
  await act(async () => root.render(null));
  await render("first", true);
  expect(host.querySelector('[aria-current="step"]')).toBeNull();
  await click("Getting started guide");
  expect(document.activeElement?.textContent).toBe("Make your first Short");
  expect(host.textContent).toContain("Step 1 of 5");
  await render("second", true);
  expect(host.textContent).toContain("Step 1 of 5");
});

it("opens after first-time onboarding even if it already queued a Short, then remembers Done", async () => {
  offerJourney("new-after-onboarding");
  await render("new-after-onboarding", false);
  for (const label of ["Create", "Track", "Review", "Publish"]) {
    await click("Next");
    expect(host.querySelector('[aria-current="step"]')?.textContent).toContain(label);
  }
  expect(host.querySelector('a[href="/publishing"]')?.textContent).toBe("Open Schedule");
  await click("Done");
  offerJourney("new-after-onboarding");
  await act(async () => root.render(null));
  await render("new-after-onboarding", false);
  expect(host.textContent).toBe("Getting started guide");
});

it("does not auto-open for an existing populated workspace or a viewer", async () => {
  await render("existing", false);
  expect(host.textContent).toBe("Getting started guide");
  await render("viewer", true, false);
  expect(host.textContent).toBe("Getting started guide");
  await click("Getting started guide");
  expect(host.textContent).toContain("An editor or owner handles creation and publishing.");
  expect(host.textContent).toContain("Step 1 of 5");
});
