# ReelFurnace brand assets — M21 proposal

The proposed **Forge / Play R** symbol combines an R-shaped production mark with a restrained signal-orange play wedge. It is an original, flat vector direction for owner review, not a final trademark or originality clearance.

- `public/brand/reelforge-mark.svg`: fixed compact icon and favicon (64x64 viewBox). The ink-blue box, cream R, orange play wedge, and teal inset are shared across all palettes and modes.
- `components/brand-logo.tsx`: shared wordmark/compact component; accessible name is ReelFurnace.
- `app/globals.css`: imports design-system tokens and applies the mark in a responsive header.

The wordmark uses system typography until the brand font is approved. Do not rasterize the logo for normal UI use. Preserve aspect ratio and clear space; do not apply gradients, glows, or independent feature-area colours. The wordmark stays solid; the box carries the brand colors. The optional Studio, Film, and Aperture UI palettes use layered neutrals with a single cobalt, orange, or teal accent respectively.

## Review before approval

Check the mark at 16, 24, 32, and 44 CSS pixels; verify dark/light contrast, desktop and mobile breakpoints, assistive-technology announcement, and trademark clearance. Run repository lint/typecheck/build. This proposal does not claim M21 is complete or production ready.
