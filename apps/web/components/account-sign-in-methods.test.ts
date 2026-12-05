// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "../lib/api";

let host: HTMLDivElement;
let root: Root;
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
});
describe("Account sign-in methods", () => {
  const profile = { userId: "u", email: "user@gmail.com", displayName: null };
  it("offers Google guidance without password-dependent settings for a Google-only account", async () => {
    const { AccountScreen } = await import("./account-screen");
    vi.spyOn(api, "me").mockResolvedValue(profile);
    vi.spyOn(api, "signInMethods").mockResolvedValue({ password: false, google: true });
    await act(async () => root.render(createElement(AccountScreen)));
    expect(host.textContent).toContain("Sign-in method");
    expect(host.textContent).toContain("Google");
    expect(host.querySelector("#current-password")).toBeNull();
    expect(host.textContent).not.toContain("Change email address");
  });
  it.each(["legacy API (endpoint missing)", "still loading"])(
    "keeps password settings for %s",
    async (scenario) => {
      const { AccountScreen } = await import("./account-screen");
      vi.spyOn(api, "me").mockResolvedValue(profile);
      vi.spyOn(api, "signInMethods").mockImplementation(() =>
        scenario === "still loading"
          ? new Promise(() => undefined)
          : Promise.reject(new ApiError(404, "Not found")),
      );
      await act(async () => root.render(createElement(AccountScreen)));
      expect(host.textContent).toContain("Change email address");
      expect(host.querySelector("#current-password")).toBeTruthy();
      expect(host.textContent).not.toContain("Sign-in method");
    },
  );
});
