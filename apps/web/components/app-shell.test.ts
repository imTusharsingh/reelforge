// @vitest-environment jsdom
import { act, createElement, type JSX, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { AppShell } from "./app-shell";

vi.mock("next/navigation", () => ({ usePathname: (): string => "/publishing" }));
vi.mock("./studio-link", () => ({
  StudioLink: ({
    children,
    onNavigate,
    ...props
  }: {
    children: ReactNode;
    onNavigate?: () => void;
    href: string;
  }): JSX.Element => createElement("a", { ...props, onClick: onNavigate }, children),
}));

describe("creator studio shell accessibility", () => {
  it("keeps a single accessible mobile sidebar without opening a dialog", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onSwitch = vi.fn();
    const onSignOut = vi.fn<() => boolean>().mockReturnValueOnce(false).mockReturnValue(true);
    try {
      await act(async () =>
        root.render(
          createElement(AppShell, {
            children: "Studio content",
            workspaceName: "Long workspace name for narrow screens",
            onWorkspaceSwitch: onSwitch,
            onSignOut,
          }),
        ),
      );
      const sidebar = host.querySelector("aside")!;
      const toggle = sidebar.querySelector<HTMLButtonElement>(".rf-sidebar-toggle")!;
      const nav = sidebar.querySelector("nav")!;
      const signOut = sidebar.querySelector<HTMLButtonElement>(".rf-mobile-signout")!;
      expect(host.querySelector("dialog")).toBeNull();
      expect(host.querySelectorAll('nav[aria-label="Studio navigation"]')).toHaveLength(1);
      expect(host.querySelector('a[href="#main-content"]')?.textContent).toContain("Skip");
      expect(host.querySelector('main[id="main-content"]')?.textContent).toContain(
        "Studio content",
      );
      expect(nav.querySelector('a[aria-current="page"]')?.getAttribute("href")).toBe("/publishing");
      const workspace = host.querySelector<HTMLButtonElement>(".rf-workspace-switch")!;
      expect(workspace.getAttribute("aria-label")).toBe(
        "Switch workspace: Long workspace name for narrow screens",
      );
      await act(async () => workspace.click());
      expect(onSwitch).toHaveBeenCalledOnce();
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      await act(async () => toggle.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      await act(async () => signOut.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      await act(async () => signOut.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(onSignOut).toHaveBeenCalledTimes(2);
      expect(localStorage.getItem("reelforge:sidebar-collapsed")).toBeNull();

      await act(async () => toggle.click());
      await act(async () =>
        nav.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
      );
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(toggle);
      expect(sidebar.querySelector("nav")).toBe(nav);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("remembers the desktop rail and keeps accessible links in the same sidebar", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    let root = createRoot(host);
    const mount = async (): Promise<void> =>
      act(async () =>
        root.render(
          createElement(AppShell, {
            children: "Studio content",
            workspaceName: "Fixture",
            onWorkspaceSwitch: () => undefined,
            onSignOut: () => true,
          }),
        ),
      );
    const toggle = (): HTMLButtonElement =>
      host.querySelector<HTMLButtonElement>(".rf-sidebar-toggle")!;
    try {
      await mount();
      const aside = host.querySelector("aside")!;
      const schedule = aside.querySelector('a[aria-label="Schedule"]')!;
      expect(toggle().closest("aside")).toBe(aside);
      expect(aside.lastElementChild?.lastElementChild).toBe(toggle());
      expect(toggle().textContent).toBe("Collapse sidebar");
      expect(aside.textContent).not.toMatch(/Workspace|Short-form production/);
      expect(toggle().getAttribute("aria-controls")).toBe(aside.id);
      expect(toggle().getAttribute("aria-expanded")).toBe("true");
      await act(async () => toggle().click());
      expect(toggle().getAttribute("aria-label")).toBe("Expand sidebar");
      expect(host.querySelector("[data-sidebar]")?.getAttribute("data-sidebar")).toBe("collapsed");
      expect(aside.querySelector('a[aria-label="Schedule"]')).toBe(schedule);
      expect(schedule.getAttribute("aria-current")).toBe("page");

      await act(async () => root.unmount());
      root = createRoot(host);
      await mount();
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
      await act(async () => toggle().click());
      expect(toggle().getAttribute("aria-expanded")).toBe("true");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      localStorage.removeItem("reelforge:sidebar-collapsed");
      vi.unstubAllGlobals();
    }
  });
});
