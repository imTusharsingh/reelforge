import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { palettes, type Palette } from "../../lib/theme-preference";

const tokenFile = new URL("../../styles/design-tokens.css", import.meta.url);
const styleFile = new URL("../../app/globals.css", import.meta.url);
const tokens = readFileSync(tokenFile, "utf8");
const styles = readFileSync(styleFile, "utf8");
function color(name: string, mode: "light" | "dark", palette: Palette): string {
  const pattern = new RegExp(`--${name}: ([^;]+);`);
  const applicable = tokens
    .split("}")
    .map((rule) => rule.split("{"))
    .filter(([selector]) => {
      const theme = /data-theme="([^"]+)"/u.exec(selector ?? "")?.[1];
      const variant = /data-palette="([^"]+)"/u.exec(selector ?? "")?.[1];
      return (
        (theme === undefined || theme === mode) && (variant === undefined || variant === palette)
      );
    })
    .map(([, declarations]) => declarations?.match(pattern)?.[1]);
  const value = applicable.filter(Boolean).at(-1);
  if (!value) throw new Error(`Missing token: ${name}`);
  const alias = /^var\(--([\w-]+)\)$/u.exec(value.trim());
  if (alias) return color(alias[1]!, mode, palette);
  if (!/^#[0-9a-f]{6}$/iu.test(value.trim()) && !/^#[0-9a-f]{3}$/iu.test(value.trim())) {
    throw new Error(`Non-color token: ${name}`);
  }
  return value.length === 4
    ? value.replace(/[0-9a-f]/giu, (digit) => digit.repeat(2))
    : value.trim();
}

function luminance(hex: string): number {
  const components = [1, 3, 5].map((index) => {
    const channel = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const red = components[0]! * 0.2126;
  const green = components[1]! * 0.7152;
  const blue = components[2]! * 0.0722;
  return red + green + blue;
}

function contrast(foreground: string, background: string): number {
  const first = luminance(foreground);
  const second = luminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

describe("Semantic contrast across studio palettes", () => {
  it.each(
    palettes.flatMap(({ id }) => [
      { palette: id, mode: "light" as const },
      { palette: id, mode: "dark" as const },
    ]),
  )("checks text, accents and status in $palette $mode", ({ palette, mode }) => {
    const token = (name: string): string => color(`rf-${name}`, mode, palette);
    for (const [front, back] of [
      ["on-accent", "accent"],
      ["on-accent-hover", "accent-hover"],
      ["text", "bg"],
      ["muted", "surface"],
      ["muted", "accent-dim"],
      ["accent", "surface"],
      ["success", "raised"],
      ["danger", "surface"],
    ] as const) {
      expect(contrast(token(front), token(back)), `${front} on ${back}`).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  });

  it("keeps the compact mark legible on its fixed housing", () => {
    const svg = readFileSync(
      new URL("../../public/brand/reelforge-mark.svg", import.meta.url),
      "utf8",
    );
    const housing = svg.match(/id="housing"[^>]+fill="(#[\da-f]{6})"/iu)?.[1];
    const glyph = svg.match(/id="glyph"[^>]+fill="(#[\da-f]{6})"/iu)?.[1];
    const wedge = svg.match(/id="signal"[^>]+fill="(#[\da-f]{6})"/iu)?.[1];
    expect(contrast(glyph!, housing!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(wedge!, housing!)).toBeGreaterThanOrEqual(3);
  });

  it("requires the stylesheet to use semantic foregrounds", () => {
    expect(styles).toContain("color: var(--rf-on-accent);");
    expect(styles).toContain("color: var(--rf-on-accent-hover);");
    expect(styles).toContain("background: var(--rf-accent);");
  });
});
