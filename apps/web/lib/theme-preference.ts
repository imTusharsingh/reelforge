export const themeKey = "reelforge.theme";
export const paletteKey = "reelforge.palette";
export type ThemePreference = "system" | "light" | "dark";

export const palettes = [
  { id: "studio", label: "Studio", description: "Graphite surfaces and a cobalt accent." },
  { id: "film", label: "Film", description: "Warm neutrals with ReelFurnace’s signal orange." },
  {
    id: "aperture",
    label: "Aperture",
    description: "Cool slate surfaces with a restrained teal accent.",
  },
  {
    id: "forge",
    label: "Ember",
    description: "Charcoal and warm paper with a furnace-orange accent.",
  },
  { id: "saffron", label: "Saffron", description: "Warm parchment and an amber-gold accent." },
  { id: "moss", label: "Moss", description: "Soft stone surfaces with a botanical green." },
  { id: "fjord", label: "Fjord", description: "Deep slate and a clear Arctic blue." },
  { id: "iris", label: "Iris", description: "Ink and lavender surfaces with a vivid violet." },
  { id: "rose", label: "Rose", description: "Plum shadows and a raspberry accent." },
  {
    id: "slate",
    label: "Slate",
    description: "Cool monochrome surfaces and a silver-blue accent.",
  },
] as const;
export type Palette = (typeof palettes)[number]["id"];
export const defaultPalette: Palette = "forge";
const paletteAliases: Record<string, Palette> = {
  ...Object.fromEntries(palettes.map(({ id }) => [id, id])),
  ember: "film",
  pine: "aperture",
  midnight: "studio",
};

export function parseTheme(value: string | null): ThemePreference {
  return value === "light" || value === "dark" ? value : "system";
}

export function parsePalette(value: string | null): Palette {
  return value && Object.hasOwn(paletteAliases, value) ? paletteAliases[value]! : defaultPalette;
}

// Apply both stored choices before first paint. System only controls the mode, not the palette.
export const themeBootScript = `(() => {
  let theme, palette;
  try {
    theme = localStorage.getItem("${themeKey}");
    palette = localStorage.getItem("${paletteKey}");
  } catch {}
  const data = document.documentElement.dataset;
  const choices = ${JSON.stringify(paletteAliases)};
  data.theme = theme === "light" || theme === "dark"
    ? theme : matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  data.palette = Object.hasOwn(choices, palette) ? choices[palette] : "${defaultPalette}";
})();`;
