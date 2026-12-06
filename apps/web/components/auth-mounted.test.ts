// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "../lib/api";
import { AuthForm } from "./auth-form";
import { AuthWorkspace } from "./auth-workspace";
import { useNotify } from "./ui/notifications";
const navigation = vi.hoisted(() => ({ pathname: "/publishing", replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: (): string => navigation.pathname,
  useRouter: (): { replace: typeof navigation.replace } => ({ replace: navigation.replace }),
}));
vi.mock("./app-shell", () => ({
  AppShell: ({
    children,
    onWorkspaceSwitch,
    onSignOut,
  }: {
    children: ReactNode;
    onWorkspaceSwitch: () => void;
    onSignOut: () => boolean;
  }): ReactNode =>
    createElement(
      "main",
      null,
      createElement("button", { onClick: onWorkspaceSwitch }, "Switch workspace"),
      createElement("button", { onClick: onSignOut }, "Sign out"),
      children,
    ),
}));
function FeedbackRun({ result }: { result: Promise<void> }): ReactNode {
  const notify = useNotify();
  return createElement(
    "div",
    null,
    createElement(
      "button",
      { onClick: () => notify({ tone: "danger", title: "Persistent run error" }) },
      "Fail now",
    ),
    createElement(
      "button",
      {
        onClick: () => void result.then(() => notify({ tone: "danger", title: "Late run error" })),
      },
      "Start old run action",
    ),
  );
}
let container: HTMLDivElement, root: Root;
async function mount(node: ReactNode): Promise<void> {
  await act(async () => root.render(node));
}
async function click(text: string): Promise<void> {
  await act(async () => {
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === text)!
      .click();
  });
}
async function fill(id: string, value: string): Promise<void> {
  await act(async () => {
    const input = container.querySelector<HTMLInputElement>(`#${id}`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submit(): Promise<void> {
  await act(async () =>
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
}
beforeEach(() => {
  navigation.pathname = "/publishing";
  navigation.replace.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
describe("authentication and Channel Brief setup", () => {
  it("renders the official Google button at the form width and follows appearance changes", async () => {
    let width = 430;
    let resize = (): void => {};
    const disconnect = vi.fn();
    const renderButton = vi.fn();
    const initialize = vi.fn();
    const cancel = vi.fn();
    const root = document.documentElement;
    const oldTheme = root.getAttribute("data-theme");
    vi.stubGlobal("google", {
      accounts: { id: { renderButton, initialize, cancel, prompt: vi.fn() } },
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe(): void {}
        disconnect = disconnect;
      },
    );
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
    try {
      root.dataset.theme = "dark";
      await mount(
        createElement(AuthForm, {
          googleClientId: "test-client",
          onAuthenticated: vi.fn().mockResolvedValue(undefined),
        }),
      );
      const host = container.querySelector(".rf-google-sign-in-button");
      expect(host).not.toBeNull();
      expect(renderButton).toHaveBeenLastCalledWith(
        host,
        expect.objectContaining({
          width: "400",
          theme: "outline_dark",
          shape: "rectangular",
        }),
      );
      resize();
      expect(renderButton).toHaveBeenCalledTimes(1);
      width = 248;
      resize();
      expect(renderButton).toHaveBeenLastCalledWith(
        host,
        expect.objectContaining({
          width: "248",
          theme: "outline_dark",
        }),
      );
      await act(async () => {
        root.dataset.theme = "light";
      });
      expect(renderButton).toHaveBeenLastCalledWith(
        host,
        expect.objectContaining({
          width: "248",
          theme: "outline",
        }),
      );
      expect(initialize).toHaveBeenCalledTimes(1);
      await mount(null);
      expect(disconnect).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      if (oldTheme === null) root.removeAttribute("data-theme");
      else root.setAttribute("data-theme", oldTheme);
    }
  });

  it("signs in, toggles visibility, validates registration and reports safe failures", async () => {
    const login = vi.spyOn(api, "login").mockResolvedValue({ userId: "user" });
    const register = vi.spyOn(api, "register").mockResolvedValue({ userId: "user" });
    const done = vi.fn().mockResolvedValue(undefined);
    await mount(createElement(AuthForm, { onAuthenticated: done, notice: "Sign-in notice" }));
    expect(container.textContent).toContain("Sign-in notice");
    await submit();
    expect(container.textContent).toContain("email");
    await fill("email", "creator@example.com");
    await fill("password", "long-password-2026");
    await click("Show");
    expect(container.querySelector<HTMLInputElement>("#password")!.type).toBe("text");
    await click("Hide");
    await submit();
    expect(login).toHaveBeenCalledOnce();
    await click("Create an account");
    expect(container.textContent).not.toContain("Sign-in notice");
    await fill("display-name", "Creator");
    expect(container.querySelector<HTMLInputElement>("#password")!.value).toBe("");
    await fill("password", "long-password-2026");
    await submit();
    expect(register).toHaveBeenCalledOnce();
    const signupGuidance =
      "Try signing in, resetting your password, or using a different email address.";
    register.mockRejectedValue(new ApiError(409, signupGuidance, "REGISTRATION_UNAVAILABLE"));
    await submit();
    expect(container.textContent).toContain("Couldn’t create an account");
    expect(container.textContent).toContain(signupGuidance);
    await click("Forgot password?");
    expect(container.querySelector("h1")?.textContent).toBe("Reset password");
    await click("Back to sign in");
    expect(container.querySelector("h1")?.textContent).toBe("Welcome back.");
    await click("Create an account");
    await fill("password", "long-password-2026");
    register.mockRejectedValue(new Error("unsafe"));
    await submit();
    expect(container.textContent).toContain("Something went wrong");
    await click("I already have an account");
    expect(container.querySelector("#display-name")).toBeNull();
  });
  it("shows Brief audience fields after signup with no workspace and restores selected workspaces", async () => {
    const list = vi.spyOn(api, "listWorkspaces").mockRejectedValue(new ApiError(401, "expired"));
    vi.spyOn(api, "login").mockResolvedValue({ userId: "user" });
    await mount(createElement(AuthWorkspace, null, "Studio content"));
    list.mockResolvedValue([]);
    await fill("email", "creator@example.com");
    await fill("password", "long-password-2026");
    await submit();
    expect([...container.querySelectorAll("form input,form select")].map((el) => el.id)).toEqual([
      "setup-channel-name",
      "setup-niche",
      "setup-audience",
      "setup-language",
    ]);
    await act(async () => root.unmount());
    root = createRoot(container);
    const workspace = { id: "workspace", name: "Science", role: "OWNER" as const };
    list.mockResolvedValue([workspace]);
    localStorage.setItem("reelforge.activeWorkspace", "workspace");
    const logout = vi.spyOn(api, "logout").mockRejectedValue(new ApiError(503, "offline"));
    await mount(createElement(AuthWorkspace, null, "Studio content"));
    expect(container.textContent).toContain("Studio content");
    await click("Sign out");
    expect(container.textContent).toContain("Sign out did not complete");
    await click("Switch workspace");
    await click("Science");
    expect(container.textContent).toContain("Studio content");
    logout.mockResolvedValue({ ok: true });
    await click("Sign out");
    expect(container.querySelector("#email")).not.toBeNull();
  });
  it.each(["workspace switch", "sign out and back in"] as const)(
    "clears old notices and discards late run results on a same-URL %s",
    async (change) => {
      const first = { id: "first", name: "Science", role: "OWNER" as const };
      const second = { id: "second", name: "History", role: "OWNER" as const };
      vi.spyOn(api, "listWorkspaces").mockResolvedValue([first, second]);
      vi.spyOn(api, "login").mockResolvedValue({ userId: "different-user" });
      vi.spyOn(api, "logout").mockResolvedValue({ ok: true });
      localStorage.setItem("reelforge.activeWorkspace", first.id);
      const delayed = Promise.withResolvers<void>();
      await mount(
        createElement(AuthWorkspace, null, createElement(FeedbackRun, { result: delayed.promise })),
      );
      await click("Fail now");
      expect(container.textContent).toContain("Persistent run error");
      await click("Start old run action");
      if (change === "workspace switch") {
        await click("Switch workspace");
        await click("History");
      } else {
        await click("Sign out");
        expect(container.textContent).not.toContain("Persistent run error");
        await fill("email", "new@example.com");
        await fill("password", "long-password-2026");
        await submit();
        await click("Science");
      }
      expect(container.textContent).not.toContain("Persistent run error");
      await act(async () => delayed.resolve());
      expect(container.textContent).not.toContain("Late run error");
      await click("Fail now");
      expect(container.textContent).toContain("Persistent run error");
    },
  );
  it("retries workspace loading and offers new channel setup for existing members", async () => {
    const list = vi.spyOn(api, "listWorkspaces").mockRejectedValue(new ApiError(503, "offline"));
    await mount(createElement(AuthWorkspace, null, "Studio"));
    expect(container.textContent).toContain("offline");
    list.mockResolvedValue([{ id: "workspace", name: "Science", role: "OWNER" }]);
    await click("Retry workspace load");
    expect(container.textContent).toContain("Studio");
    await click("Switch workspace");
    await click("Set up a new channel");
    expect([...container.querySelectorAll("form input,form select")].map((el) => el.id)).toEqual([
      "setup-channel-name",
      "setup-niche",
      "setup-audience",
      "setup-language",
    ]);
  });
});

describe("public entry and auth routes", () => {
  it("shows the public home only when the root session is cleanly anonymous", async () => {
    navigation.pathname = "/";
    vi.stubGlobal("matchMedia", (query: string): Partial<MediaQueryList> => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = vi.fn();
        disconnect = vi.fn();
      },
    );
    vi.spyOn(api, "listWorkspaces").mockRejectedValue(new ApiError(401, "anonymous"));
    await mount(createElement(AuthWorkspace, null, "Private studio content"));
    expect(container.querySelector("h1")?.getAttribute("aria-label")).toBe("Make ideas move.");
    expect(container.querySelector('a[href="/sign-in"]')?.textContent).toBe("Sign in");
    expect(container.querySelector('a[href="/create-account"]')?.textContent).toBe(
      "Create an account",
    );
    expect(container.textContent).not.toContain("Private studio content");
    expect(container.querySelector("form")).toBeNull();
  });

  it("does not mask transport errors as an anonymous homepage", async () => {
    navigation.pathname = "/";
    const list = vi.spyOn(api, "listWorkspaces").mockRejectedValue(new TypeError("offline"));
    await mount(createElement(AuthWorkspace, null, "Private studio content"));
    expect(container.textContent).toContain("Could not restore your session");
    expect(container.textContent).not.toContain("Private studio content");
    expect(container.querySelector('a[href="/create-account"]')).toBeNull();
    list.mockResolvedValue([{ id: "workspace", name: "Science", role: "OWNER" }]);
    await click("Retry workspace load");
    expect(container.textContent).toContain("Private studio content");
  });

  it("opens registration directly and replaces the auth URL after workspace selection", async () => {
    navigation.pathname = "/create-account";
    const list = vi.spyOn(api, "listWorkspaces").mockRejectedValue(new ApiError(401, "anonymous"));
    vi.spyOn(api, "register").mockResolvedValue({ userId: "user" });
    await mount(createElement(AuthWorkspace, null, "Private studio content"));
    await fill("display-name", "Creator");
    await fill("email", "creator@example.com");
    await fill("password", "long-password-2026");
    list.mockResolvedValue([{ id: "workspace", name: "Science", role: "OWNER" }]);
    await submit();
    expect(navigation.replace).toHaveBeenCalledExactlyOnceWith("/");
    expect(container.textContent).not.toContain("Private studio content");
    navigation.pathname = "/";
    await mount(createElement(AuthWorkspace, null, "Private studio content"));
    expect(container.textContent).toContain("Private studio content");
  });
});
