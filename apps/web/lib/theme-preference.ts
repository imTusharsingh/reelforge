export const themeKey = "reelforge.theme";
export const paletteKey = "reelforge.palette";
export type ThemePreference = "system" | "light" | "dark";

export const palettes = [
  { id: "ember", label: "Ember", description: "ReelForge’s signature orange and charcoal." },
  { id: "pine", label: "Pine", description: "Forest greens with soft sage surfaces." },
  { id: "midnight", label: "Midnight", description: "Cool ink blue with a periwinkle accent." },
] as const;
export type Palette = (typeof palettes)[number]["id"];

export function parseTheme(value: string | null): ThemePreference {
  return value === "light" || value === "dark" ? value : "system";
}

export function parsePalette(value: string | null): Palette {
  return palettes.find((option) => option.id === value)?.id ?? "ember";
}

// Apply both stored choices before first paint. System only controls the mode, not the palette.
export const themeBootScript = `(() => {
  let theme, palette;
  try {
    theme = localStorage.getItem("${themeKey}");
    palette = localStorage.getItem("${paletteKey}");
  } catch {}
  const data = document.documentElement.dataset;
  data.theme = theme === "light" || theme === "dark"
    ? theme : matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  data.palette = ${JSON.stringify(palettes.map(({ id }) => id))}.includes(palette) ? palette : "ember";
})();`;
