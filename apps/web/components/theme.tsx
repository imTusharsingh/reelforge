"use client";

import { useEffect, useState, type JSX } from "react";
import { Card, SelectField } from "./ui/primitives";
import { parseTheme, themeKey, type ThemePreference } from "../lib/theme-preference";

const systemLight = "(prefers-color-scheme: light)";
const changed = "reelforge:theme";
let localChoice: ThemePreference | undefined;

function preference(): ThemePreference {
  if (localChoice !== undefined) return localChoice;
  try {
    return parseTheme(window.localStorage.getItem(themeKey));
  } catch {
    return "system";
  }
}

function applyTheme(value: ThemePreference): void {
  document.documentElement.dataset.theme =
    value === "system" ? (window.matchMedia(systemLight).matches ? "light" : "dark") : value;
}

export function ThemeRuntime(): null {
  useEffect(() => {
    const media = window.matchMedia(systemLight);
    const update = (): void => applyTheme(preference());
    const sync = (event: StorageEvent): void => {
      if (event.key === themeKey || event.key === null) {
        localChoice = undefined;
        window.dispatchEvent(new Event(changed));
      }
    };
    update();
    media.addEventListener("change", update);
    window.addEventListener(changed, update);
    window.addEventListener("storage", sync);
    return (): void => {
      media.removeEventListener("change", update);
      window.removeEventListener(changed, update);
      window.removeEventListener("storage", sync);
    };
  }, []);
  return null;
}

export function AppearanceSettings(): JSX.Element {
  const [value, setValue] = useState<ThemePreference>("system");
  useEffect(() => {
    const update = (): void => setValue(preference());
    update();
    window.addEventListener(changed, update);
    return (): void => window.removeEventListener(changed, update);
  }, []);
  const choose = (raw: string): void => {
    localChoice = parseTheme(raw);
    try {
      window.localStorage.setItem(themeKey, localChoice);
    } catch {
      // The current tab can still use the choice when storage is disabled.
    }
    window.dispatchEvent(new Event(changed));
  };
  return (
    <Card className="rf-stack">
      <h2>Appearance</h2>
      <SelectField
        id="studio-theme"
        label="Theme"
        value={value}
        onChange={(e) => choose(e.target.value)}
      >
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </SelectField>
      <p>System follows your device. Your choice is saved in this browser.</p>
    </Card>
  );
}
