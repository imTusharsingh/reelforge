"use client";

import { useEffect, useState, type JSX } from "react";
import { Card, SelectField } from "./ui/primitives";
import {
  defaultPalette,
  paletteKey,
  palettes,
  parsePalette,
  parseTheme,
  themeKey,
  type Palette,
  type ThemePreference,
} from "../lib/theme-preference";

type Appearance = { mode: ThemePreference; palette: Palette };
const defaults: Appearance = { mode: "system", palette: defaultPalette };
const systemLight = "(prefers-color-scheme: light)";
const changed = "reelforge:theme";
const ephemeral = new Map<string, string>();

function stored(key: string): string | null {
  try {
    return ephemeral.get(key) ?? window.localStorage.getItem(key);
  } catch {
    return ephemeral.get(key) ?? null;
  }
}
function appearance(): Appearance {
  return { mode: parseTheme(stored(themeKey)), palette: parsePalette(stored(paletteKey)) };
}

function applyAppearance(): void {
  const { mode, palette } = appearance();
  const { dataset } = document.documentElement;
  dataset.theme =
    mode === "system" ? (window.matchMedia(systemLight).matches ? "light" : "dark") : mode;
  dataset.palette = palette;
}

export function ThemeRuntime(): null {
  useEffect(() => {
    const media = window.matchMedia(systemLight);
    const sync = (event: StorageEvent): void => {
      if (event.key === null) ephemeral.clear();
      else if (event.key === themeKey || event.key === paletteKey) ephemeral.delete(event.key);
      else return;
      window.dispatchEvent(new Event(changed));
    };
    applyAppearance();
    media.addEventListener("change", applyAppearance);
    window.addEventListener(changed, applyAppearance);
    window.addEventListener("storage", sync);
    return (): void => {
      media.removeEventListener("change", applyAppearance);
      window.removeEventListener(changed, applyAppearance);
      window.removeEventListener("storage", sync);
    };
  }, []);
  return null;
}

function saveAppearance(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
    ephemeral.delete(key);
  } catch {
    // The current tab can still use the choice when storage is disabled.
    ephemeral.set(key, value);
  }
  window.dispatchEvent(new Event(changed));
}

export function AppearanceSettings(): JSX.Element {
  const [value, setValue] = useState(defaults);
  useEffect(() => {
    const update = (): void => setValue(appearance());
    update();
    window.addEventListener(changed, update);
    return (): void => window.removeEventListener(changed, update);
  }, []);
  return (
    <Card className="rf-stack">
      <div>
        <h2>Appearance</h2>
        <p>Mix any palette with Light, Dark, or your device’s setting.</p>
      </div>
      <SelectField
        id="studio-theme"
        label="Mode"
        value={value.mode}
        onChange={(e) => saveAppearance(themeKey, parseTheme(e.target.value))}
      >
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </SelectField>
      <PalettePicker value={value.palette} />
      <p className="rf-muted">
        System follows your device. Your choices are saved in this browser.
      </p>
    </Card>
  );
}

function PalettePicker({ value }: { value: Palette }): JSX.Element {
  return (
    <fieldset>
      <legend>Color palette</legend>
      <div className="rf-palettes">
        {palettes.map(({ id, label, description }) => (
          <label className="rf-palette" key={id} data-palette-option={id}>
            <input
              type="radio"
              name="studio-palette"
              value={id}
              checked={value === id}
              onChange={() => saveAppearance(paletteKey, id)}
            />
            <span className="rf-palette-swatch" aria-hidden="true" />
            <span>
              <strong>{label}</strong>
              <small>{description}</small>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
