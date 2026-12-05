// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthForm } from "./auth-form";
import { AuthWorkspace } from "./auth-workspace";
import { api, ApiError, type Workspace } from "../lib/api";
import { studioDestination } from "../lib/session-policy";

const nav = vi.hoisted(() => ({ replace: vi.fn(), path: "/sign-in" }));
vi.mock("next/navigation", () => ({
  useRouter: (): { replace: typeof nav.replace } => ({ replace: nav.replace }),
  usePathname: (): string => nav.path,
}));
vi.mock("./app-shell", () => ({
  AppShell: ({
    children,
    onSignOut,
  }: {
    children: ReactNode;
    onSignOut: () => boolean;
  }): ReactNode =>
    createElement(
      "main",
      null,
      createElement("button", { onClick: onSignOut }, "Sign out"),
      children,
    ),
}));
type Init = { callback: (response: { credential: string }) => void };
const initialize = vi.fn<(options: Init) => void>();
const id = { initialize, renderButton: vi.fn(), prompt: vi.fn(), cancel: vi.fn() };
const scriptSelector = 'script[src="https://accounts.google.com/gsi/client"]';
const done = vi.fn(async (): Promise<void> => {});
let host: HTMLDivElement;
let root: Root;
function installGoogle(): void {
  vi.stubGlobal("google", { accounts: { id } });
}
function callback(): Init["callback"] {
  return initialize.mock.calls.at(-1)![0].callback;
}
async function form(clientId: string | null): Promise<void> {
  await act(async () =>
    root.render(createElement(AuthForm, { onAuthenticated: done, googleClientId: clientId })),
  );
}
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
  vi.restoreAllMocks();
  vi.clearAllMocks();
  window.localStorage.clear();
});
describe("Google on Studio auth forms", () => {
  it("retries a failed GIS script load", async () => {
    await form("client");
    await act(async () => {
      document.querySelector(scriptSelector)!.dispatchEvent(new Event("error"));
    });
    const retry = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Retry Google sign-in",
    );
    expect(retry).toBeDefined();
    await act(async () => retry!.click());
    const script = document.querySelector(scriptSelector)!;
    installGoogle();
    await act(async () => {
      script.dispatchEvent(new Event("load"));
    });
    expect(id.renderButton).toHaveBeenCalledOnce();
    script.remove();
  });
  it("keeps the rendered button and prompt lifetime across a rejected password submission", async () => {
    installGoogle();
    const pending = Promise.withResolvers<{ userId: string }>();
    vi.spyOn(api, "login").mockReturnValue(pending.promise);
    const google = vi.spyOn(api, "googleLogin");
    id.renderButton.mockImplementationOnce((el: HTMLElement) =>
      el.append(document.createElement("iframe")),
    );
    await form("client");
    for (const [name, value] of [
      ["email", "creator@example.com"],
      ["password", "long-password-example"],
    ] as const) {
      const field = host.querySelector<HTMLInputElement>("#" + name)!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field,
          value,
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    await act(async () => {
      host
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => callback()({ credential: "ignored" }));
    expect(google).not.toHaveBeenCalled();
    await act(async () => pending.reject(new ApiError(401, "Invalid credentials")));
    expect(host.textContent).toContain("Invalid credentials");
    expect(host.querySelector("iframe")).toBeTruthy();
    expect(initialize).toHaveBeenCalledOnce();
    expect(id.prompt).toHaveBeenCalledOnce();
  });
  it("ignores deferred config after another tab restores a workspace", async () => {
    installGoogle();
    const config = Promise.withResolvers<{ clientId: string }>();
    vi.spyOn(api, "googleConfig").mockReturnValue(config.promise);
    vi.spyOn(api, "listWorkspaces")
      .mockRejectedValueOnce(new ApiError(401, "signed out"))
      .mockResolvedValue([{ id: "w", name: "Studio", role: "OWNER" }]);
    await act(async () => root.render(createElement(AuthWorkspace, { children: "studio" })));
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "reelforge.signIn" }));
    });
    expect(nav.replace).toHaveBeenCalled();
    await act(async () => config.resolve({ clientId: "client" }));
    expect(initialize).not.toHaveBeenCalled();
    expect(host.querySelector("#password")).toBeNull();
  });
  it("waits for configuration, shares a pending script across mounts and cancels stale callbacks", async () => {
    await form(null);
    expect(document.querySelector(scriptSelector)).toBeNull();
    await form("client");
    const script = document.querySelector(scriptSelector)!;
    await form(null);
    await form("client");
    expect(document.querySelectorAll(scriptSelector)).toHaveLength(1);
    installGoogle();
    await act(async () => {
      script.dispatchEvent(new Event("load"));
    });
    expect(initialize).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        client_id: "client",
        callback: expect.any(Function),
        auto_select: false,
        use_fedcm_for_prompt: true,
      }),
    );
    expect(id.renderButton).toHaveBeenCalledOnce();
    expect(id.prompt).toHaveBeenCalledOnce();
    const login = vi.spyOn(api, "googleLogin");
    const expired = callback();
    await form(null);
    expect(id.cancel).toHaveBeenCalledOnce();
    expired({ credential: "ignored" });
    expect(login).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    script.remove();
  });
  it("posts the credential with both CSRF tokens and shares the password completion callback", async () => {
    installGoogle();
    const send = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      if (url === "/api/v1/auth/csrf") {
        document.cookie = "reelforge_csrf=app; path=/";
        document.cookie = "g_csrf_token=gis; path=/";
        return Response.json({ token: "app" });
      }
      return Response.json({ userId: "user" });
    });
    vi.stubGlobal("fetch", send);
    await form("client");
    await act(async () => callback()({ credential: "signed-token" }));
    expect(send.mock.calls[1]?.[0]).toBe("/api/v1/auth/google");
    const options = send.mock.calls[1]?.[1];
    expect(options?.method).toBe("POST");
    expect(options?.credentials).toBe("include");
    expect(new Headers(options?.headers).get("X-CSRF-Token")).toBe("app");
    expect(JSON.parse(String(options?.body))).toEqual({
      credential: "signed-token",
      g_csrf_token: "gis",
    });
    expect(done).toHaveBeenCalledOnce();
  });
  it("keeps the signup button available when One Tap is blocked and shows inline errors", async () => {
    installGoogle();
    id.prompt.mockImplementationOnce(() => {
      throw new Error("One Tap blocked");
    });
    vi.spyOn(api, "googleLogin").mockRejectedValue(
      new ApiError(403, "New account registration is closed."),
    );
    await act(async () =>
      root.render(
        createElement(AuthForm, {
          initialMode: "register",
          onAuthenticated: done,
          googleClientId: "client",
        }),
      ),
    );
    expect(id.renderButton).toHaveBeenCalledOnce();
    await act(async () => callback()({ credential: "signed-token" }));
    expect(host.textContent).toContain("New account registration is closed.");
    expect(host.querySelector("#password")).toBeTruthy();
  });
  it.each(["signed in", "workspace service unavailable", "workspace access denied"])(
    "suppresses GIS when %s",
    async (scenario) => {
      installGoogle();
      const list = vi.spyOn(api, "listWorkspaces");
      if (scenario === "signed in")
        list.mockResolvedValue([{ id: "w", name: "Studio", role: "OWNER" }]);
      else
        list.mockRejectedValue(
          new ApiError(scenario === "workspace access denied" ? 403 : 503, "unavailable"),
        );
      const lookup = vi.spyOn(api, "googleConfig").mockResolvedValue({ clientId: "client" });
      await act(async () => root.render(createElement(AuthWorkspace, { children: "studio" })));
      expect(lookup).not.toHaveBeenCalled();
      expect(id.prompt).not.toHaveBeenCalled();
      expect(id.renderButton).not.toHaveBeenCalled();
    },
  );
  it("uses the same safe next destination after a Google login", async () => {
    installGoogle();
    window.history.replaceState(null, "", "/sign-in?next=%2Fruns%3Ftab%3Drecent");
    const list = vi
      .spyOn(api, "listWorkspaces")
      .mockRejectedValueOnce(new ApiError(401, "signed out"));
    vi.spyOn(api, "googleConfig").mockResolvedValue({ clientId: "client" });
    vi.spyOn(api, "googleLogin").mockResolvedValue({ userId: "user" });
    await act(async () => root.render(createElement(AuthWorkspace, { children: "studio" })));
    list.mockResolvedValue([{ id: "w", name: "Studio", role: "OWNER" }]);
    await act(async () => callback()({ credential: "signed-token" }));
    expect(id.cancel).toHaveBeenCalled();
    expect(nav.replace).toHaveBeenCalledWith("/runs?tab=recent");
    window.history.replaceState(null, "", "/");
    for (const value of [
      "/sign-in/?next=%2Fruns",
      "/create-account///?next=%2Fruns",
      "//external.test",
      "https://external.test",
      "/a/..//external.test",
      "/\\external.test",
      "/%2fexternal.test",
      "javascript:alert(1)",
    ])
      expect(studioDestination("?next=" + encodeURIComponent(value))).toBe("/");
  });
});

describe("Google config outage", () => {
  const signedOut = (): void => {
    vi.spyOn(api, "listWorkspaces").mockRejectedValue(new ApiError(401, "signed out"));
  };
  const retryButton = (): HTMLButtonElement | undefined =>
    [...host.querySelectorAll("button")].find((b) => b.textContent === "Retry Google sign-in");
  it("keeps the password form, distinguishes failure from disabled, and recovers on retry", async () => {
    installGoogle();
    signedOut();
    const config = vi
      .spyOn(api, "googleConfig")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ clientId: "client" });
    await act(async () => root.render(createElement(AuthWorkspace, { children: "studio" })));
    expect(host.querySelector("#password")).toBeTruthy();
    expect(retryButton()).toBeDefined();
    expect(initialize).not.toHaveBeenCalled();
    await act(async () => retryButton()!.click());
    expect(config).toHaveBeenCalledTimes(2);
    expect(retryButton()).toBeUndefined();
    expect(initialize).toHaveBeenCalledOnce();
    expect(host.querySelector("#password")).toBeTruthy();
  });
  it("shows no retry when Google sign-in is confirmed disabled", async () => {
    signedOut();
    vi.spyOn(api, "googleConfig").mockResolvedValue({ clientId: null });
    await act(async () => root.render(createElement(AuthWorkspace, { children: "studio" })));
    expect(retryButton()).toBeUndefined();
    expect(initialize).not.toHaveBeenCalled();
    expect(host.querySelector("#password")).toBeTruthy();
  });
  it("ignores a config retry that resolves after the view is no longer signed out", async () => {
    installGoogle();
    const list = vi.spyOn(api, "listWorkspaces").mockRejectedValue(new ApiError(401, "signed out"));
    const late = Promise.withResolvers<{ clientId: string }>();
    vi.spyOn(api, "googleConfig")
      .mockRejectedValueOnce(new Error("offline"))
      .mockReturnValueOnce(late.promise);
    await act(async () => root.render(createElement(AuthWorkspace, { children: "studio" })));
    await act(async () => retryButton()!.click());
    list.mockResolvedValue([{ id: "w", name: "Studio", role: "OWNER" }]);
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "reelforge.signIn" }));
    });
    await act(async () => late.resolve({ clientId: "client" }));
    expect(initialize).not.toHaveBeenCalled();
  });
});

describe("Signed-in tabs follow identity changes made in another tab", () => {
  beforeEach(() => {
    nav.path = "/publishing";
  });
  afterEach(() => {
    nav.path = "/sign-in";
  });
  const studioText = (): boolean => host.textContent?.includes("studio-content") ?? false;
  it("drops identity-scoped views and reloads for the new account on sign-in elsewhere", async () => {
    window.localStorage.setItem("reelforge.activeWorkspace", "shared");
    const list = vi
      .spyOn(api, "listWorkspaces")
      .mockResolvedValue([{ id: "shared", name: "Shared", role: "OWNER" }]);
    await act(async () =>
      root.render(createElement(AuthWorkspace, { children: "studio-content" })),
    );
    expect(studioText()).toBe(true);
    const next = Promise.withResolvers<Workspace[]>();
    list.mockReturnValue(next.promise);
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "reelforge.signIn" }));
    });
    // The first account's views are gone before the second account is established.
    expect(studioText()).toBe(false);
    await act(async () => next.resolve([{ id: "shared", name: "Shared", role: "VIEWER" }]));
    expect(studioText()).toBe(true);
    expect(list).toHaveBeenCalledTimes(2);
  });
  it("returns to sign-in when another tab signs out", async () => {
    vi.spyOn(api, "googleConfig").mockResolvedValue({ clientId: null });
    vi.spyOn(api, "listWorkspaces").mockResolvedValue([{ id: "w", name: "Studio", role: "OWNER" }]);
    await act(async () =>
      root.render(createElement(AuthWorkspace, { children: "studio-content" })),
    );
    expect(studioText()).toBe(true);
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "reelforge.signOut" }));
    });
    expect(studioText()).toBe(false);
    expect(host.querySelector("#password")).toBeTruthy();
  });
  it("announces both transitions to other tabs", async () => {
    const set = vi.spyOn(Storage.prototype, "setItem");
    vi.spyOn(api, "googleConfig").mockResolvedValue({ clientId: null });
    vi.spyOn(api, "login").mockResolvedValue({ userId: "u" });
    vi.spyOn(api, "logout").mockResolvedValue(undefined as never);
    vi.spyOn(api, "listWorkspaces")
      .mockRejectedValueOnce(new ApiError(401, "signed out"))
      .mockResolvedValue([{ id: "w", name: "Studio", role: "OWNER" }]);
    await act(async () =>
      root.render(createElement(AuthWorkspace, { children: "studio-content" })),
    );
    for (const [name, value] of [
      ["email", "creator@example.com"],
      ["password", "long-password-example"],
    ] as const) {
      const field = host.querySelector<HTMLInputElement>("#" + name)!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field,
          value,
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    await act(async () => {
      host
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(set.mock.calls.some(([key]) => key === "reelforge.signIn")).toBe(true);
    const logout = [...host.querySelectorAll("button")].find((b) =>
      /sign out|log out/i.test(b.textContent ?? ""),
    );
    expect(logout).toBeDefined();
    await act(async () => logout!.click());
    expect(set.mock.calls.some(([key]) => key === "reelforge.signOut")).toBe(true);
  });
});
