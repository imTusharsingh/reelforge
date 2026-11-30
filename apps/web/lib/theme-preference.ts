export const themeKey = "reelforge.theme";
export type ThemePreference = "system" | "light" | "dark";

export function parseTheme(value: string | null): ThemePreference {
  return value === "light" || value === "dark" ? value : "system";
}

// Resolve an explicit choice before first paint; System uses the browser preference.
export const themeBootScript = `(() => {
  let theme;
  try { theme = localStorage.getItem("${themeKey}"); } catch {}
  document.documentElement.dataset.theme = theme === "light" || theme === "dark"
    ? theme : matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
})();`;
