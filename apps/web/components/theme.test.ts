// @vitest-environment jsdom
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { paletteKey, themeBootScript, themeKey } from "../lib/theme-preference";
import { AppearanceSettings, ThemeRuntime } from "./theme";

it("resolves both saved choices before paint and rejects unknown palettes", () => {
  const evaluate = (mode: string | null, palette: string | null, light: boolean): DOMStringMap => {
    const dataset = {} as DOMStringMap;
    new Function("document", "localStorage", "matchMedia", themeBootScript)(
      { documentElement: { dataset } },
      { getItem: (key: string): string | null => (key === themeKey ? mode : palette) },
      () => ({ matches: light }),
    );
    return dataset;
  };
  expect(evaluate("light", "midnight", false)).toEqual({ theme: "light", palette: "midnight" });
  expect(evaluate("system", "pine", false)).toEqual({ theme: "dark", palette: "pine" });
  expect(evaluate(null, "wrong", true)).toEqual({ theme: "light", palette: "ember" });
});

it("switches palettes separately from mode, follows system changes, and receives storage updates", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const media = new EventTarget();
  Object.defineProperty(media, "matches", { value: false, writable: true });
  vi.stubGlobal("matchMedia", () => media);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const { dataset } = document.documentElement;
  localStorage.setItem(themeKey, "system");
  localStorage.setItem(paletteKey, "midnight");
  try {
    await act(async () =>
      root.render(
        createElement(
          Fragment,
          null,
          createElement(ThemeRuntime),
          createElement(AppearanceSettings),
        ),
      ),
    );
    expect([dataset.theme, dataset.palette]).toEqual(["dark", "midnight"]);
    const pine = host.querySelector<HTMLInputElement>('input[value="pine"]')!;
    await act(async () => pine.click());
    expect(localStorage.getItem(paletteKey)).toBe("pine");
    expect([dataset.theme, dataset.palette]).toEqual(["dark", "pine"]);
    Object.defineProperty(media, "matches", { value: true });
    await act(async () => {
      media.dispatchEvent(new Event("change"));
    });
    expect([dataset.theme, dataset.palette]).toEqual(["light", "pine"]);
    localStorage.setItem(paletteKey, "ember");
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: paletteKey }));
    });
    expect([dataset.theme, dataset.palette]).toEqual(["light", "ember"]);
    expect(host.querySelector<HTMLInputElement>('input[value="ember"]')?.checked).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
    delete dataset.theme;
    delete dataset.palette;
    vi.unstubAllGlobals();
  }
});
