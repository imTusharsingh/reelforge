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
  expect(evaluate("light", "midnight", false)).toEqual({ theme: "light", palette: "studio" });
  expect(evaluate("system", "pine", false)).toEqual({ theme: "dark", palette: "aperture" });
  expect(evaluate("dark", "ember", true)).toEqual({ theme: "dark", palette: "film" });
  expect(evaluate(null, "constructor", true)).toEqual({ theme: "light", palette: "forge" });
  expect(evaluate(null, null, true)).toEqual({ theme: "light", palette: "forge" });
  expect(evaluate("dark", "iris", true)).toEqual({ theme: "dark", palette: "iris" });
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
  localStorage.setItem(paletteKey, "studio");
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
    expect([dataset.theme, dataset.palette]).toEqual(["dark", "studio"]);
    expect(host.querySelectorAll('input[name="studio-palette"]')).toHaveLength(10);
    const aperture = host.querySelector<HTMLInputElement>('input[value="aperture"]')!;
    await act(async () => aperture.click());
    expect(localStorage.getItem(paletteKey)).toBe("aperture");
    expect([dataset.theme, dataset.palette]).toEqual(["dark", "aperture"]);
    Object.defineProperty(media, "matches", { value: true });
    await act(async () => {
      media.dispatchEvent(new Event("change"));
    });
    expect([dataset.theme, dataset.palette]).toEqual(["light", "aperture"]);
    localStorage.setItem(paletteKey, "film");
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: paletteKey }));
    });
    expect([dataset.theme, dataset.palette]).toEqual(["light", "film"]);
    expect(host.querySelector<HTMLInputElement>('input[value="film"]')?.checked).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
    delete dataset.theme;
    delete dataset.palette;
    vi.unstubAllGlobals();
  }
});
