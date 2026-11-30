"use client";

import { useEffect, useState, type CSSProperties, type RefObject } from "react";

type Size = { width: number; height: number };
type Box = Size & { top: number; left: number };
type Geometry = { spotlight: Box | null; viewport: Size; panelHeight: number };
type Measurement = Geometry & { selector: string | null; anchor: string | null };
const gap = 14;

export function useTourSpotlight(
  selector: string | null,
  panel: RefObject<HTMLDivElement | null>,
): Geometry & { measured: boolean; anchor: string | null } {
  const [geometry, setGeometry] = useState<Measurement>({
    selector: null,
    anchor: null,
    spotlight: null,
    viewport: { width: 0, height: 0 },
    panelHeight: 0,
  });
  useEffect(() => {
    let frame = 0;
    let last: Element | null = null;
    const resize = new ResizeObserver(() => schedule());
    const measure = (): void => {
      const viewport = { width: document.documentElement.clientWidth, height: window.innerHeight };
      const panelHeight = panel.current?.offsetHeight ?? 0;
      const target = selector ? findAnchor(selector) : null;
      const element = target?.element ?? null;
      if (element !== last) {
        if (last) resize.unobserve(last);
        if (element) {
          resize.observe(element);
          const r = element.getBoundingClientRect();
          const bottom =
            viewport.width < 900 ? viewport.height - panelHeight - gap : viewport.height - gap;
          if (r.top < gap || r.bottom > bottom)
            element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        }
        last = element;
      }
      const spotlight = element ? paddedBox(element.getBoundingClientRect(), viewport) : null;
      const next = { selector, anchor: target?.matched ?? null, spotlight, viewport, panelHeight };
      setGeometry((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
    };
    const schedule = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    if (panel.current) resize.observe(panel.current);
    const observer = new MutationObserver(schedule);
    const main = document.getElementById("main-content");
    if (main) observer.observe(main, { childList: true, subtree: true });
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    schedule();
    return (): void => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      resize.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
    };
  }, [selector, panel]);
  if (geometry.selector !== selector)
    return { ...geometry, measured: false, spotlight: null, anchor: null };
  return { ...geometry, measured: true };
}

function findAnchor(selector: string): { element: Element; matched: string } | null {
  // Selector order is priority, not document order (e.g. a real control before a fallback heading).
  for (const candidate of selector.split(",")) {
    const matched = candidate.trim();
    const element = document.querySelector(matched);
    if (element?.getClientRects().length) return { element, matched };
  }
  return null;
}

function paddedBox(rect: DOMRect, viewport: Size): Box {
  const left = Math.max(4, rect.left - 6);
  const top = Math.max(4, rect.top - 6);
  return {
    left,
    top,
    width: Math.max(0, Math.min(viewport.width - 4, rect.right + 6) - left),
    height: Math.max(0, Math.min(viewport.height - 4, rect.bottom + 6) - top),
  };
}

export function placeTourCard(
  anchor: Box | null,
  viewport: Size,
  panelHeight: number,
): CSSProperties {
  const width = Math.min(352, viewport.width - 2 * gap);
  if (!viewport.width) return {};
  if (viewport.width < 900) {
    const overlap = anchor && anchor.top + anchor.height + gap > viewport.height - panelHeight;
    return {
      left: (viewport.width - width) / 2,
      width,
      ...(overlap && anchor.top > panelHeight + 2 * gap ? { top: gap } : { bottom: gap }),
    };
  }
  if (!anchor) return { top: "50%", left: "50%", transform: "translate(-50%, -50%)", width };
  const right = anchor.left + anchor.width + gap;
  const left = anchor.left - gap - width;
  const beside = Math.max(gap, Math.min(anchor.top, viewport.height - panelHeight - gap));
  if (right + width + gap <= viewport.width) return { left: right, top: beside, width };
  if (left >= gap) return { left, top: beside, width };
  const below = anchor.top + anchor.height + gap;
  const above = anchor.top - panelHeight - gap;
  return {
    width,
    left: Math.min(Math.max(gap, anchor.left), viewport.width - width - gap),
    top: below + panelHeight + gap <= viewport.height ? below : Math.max(gap, above),
  };
}
