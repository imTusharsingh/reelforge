export type Point = { x: number; y: number };

type Bounds = { left: number; right: number; top: number; bottom: number };

export type FurnaceLayout = {
  bounds: Bounds;
  anchor: Point;
  size: Point;
  controls: Bounds[];
};

const controls = "a[href],button,input,textarea,select,summary,[role='button'],[role='link']";
const pad = 8;

export const home: Point = { x: 0, y: 0 };

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function measure(stage: HTMLElement, button: HTMLButtonElement): FurnaceLayout {
  const { left, top, right, bottom } = stage.getBoundingClientRect();
  const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = button;
  const visibleControls = [];
  for (const control of document.querySelectorAll(controls)) {
    if (control === button) continue;
    const rect = control.getBoundingClientRect();
    if (
      rect.width > 0 &&
      rect.height > 0 &&
      rect.bottom >= top &&
      rect.top <= bottom &&
      rect.right >= left &&
      rect.left <= right
    ) {
      visibleControls.push(rect);
    }
  }

  return {
    anchor: { x: left + offsetLeft, y: top + offsetTop },
    size: { x: offsetWidth, y: offsetHeight },
    bounds: {
      left: Math.min(0, pad - offsetLeft),
      right: Math.max(0, stage.clientWidth - offsetLeft - offsetWidth - pad),
      top: Math.min(0, pad - offsetTop),
      bottom: 0,
    },
    controls: visibleControls,
  };
}

export function clear(layout: FurnaceLayout, point: Point): boolean {
  const left = layout.anchor.x + point.x;
  const top = layout.anchor.y + point.y;

  return !layout.controls.some(
    (rect) =>
      left < rect.right + pad &&
      left + layout.size.x + pad > rect.left &&
      top < rect.bottom + pad &&
      top + layout.size.y + pad > rect.top,
  );
}

export function interpolate(from: Point, to: Point, progress: number): Point {
  return { x: from.x + (to.x - from.x) * progress, y: from.y + (to.y - from.y) * progress };
}

export function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function clearPath(layout: FurnaceLayout, from: Point, to: Point): boolean {
  const samples = Math.max(1, Math.ceil(distance(from, to) / pad));
  let leavingOverlap = !clear(layout, from);
  for (let step = 1; step <= samples; step += 1) {
    if (clear(layout, interpolate(from, to, step / samples))) leavingOverlap = false;
    else if (!leavingOverlap) return false;
  }

  return !leavingOverlap;
}

export function floorNear(layout: FurnaceLayout, x: number): Point {
  const { left, right } = layout.bounds;
  const start = clamp(x, left, right);

  for (let delta = 0; delta <= right - left; delta += 16) {
    const before = { x: Math.max(left, start - delta), y: 0 };
    const after = { x: Math.min(right, start + delta), y: 0 };
    if (clear(layout, before)) return before;
    if (clear(layout, after)) return after;
  }

  // No space on the floor. Keep the overlay passive over underlying controls.
  return { x: start, y: 0 };
}

function nearbyDetour(layout: FurnaceLayout, from: Point): Point | null {
  const { left, right, top } = layout.bounds;
  const upper = Math.max(top, -240, from.y - 105);
  const lower = Math.min(0, from.y + 105);
  // Rows of controls can block every long path along the bottom.
  const candidates = [
    { x: from.x, y: upper },
    { x: clamp(from.x - 146, left, right), y: from.y },
    { x: clamp(from.x + 146, left, right), y: from.y },
    { x: from.x, y: lower },
  ];
  return candidates.find((to) => distance(from, to) >= 27 && clearPath(layout, from, to)) ?? null;
}

export function roamingTarget(layout: FurnaceLayout, from: Point): Point | null {
  const { left, right, top } = layout.bounds;
  const middle = (left + right) / 2;
  const edge = from.x > middle ? right : left;
  const margin = Math.abs(edge - from.x) <= 95;
  const exploreMargin = margin && from.y === 0 && Math.random() < 0.45;
  if (
    !exploreMargin &&
    distance(from, home) >= 27 &&
    Math.random() < 0.16 &&
    clearPath(layout, from, home)
  ) {
    return interpolate(from, home, Math.min(1, 345 / distance(from, home)));
  }

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const target =
      exploreMargin && attempt < 3
        ? { x: edge, y: Math.max(top, -65 - Math.random() * 130) }
        : { x: left + Math.random() * (right - left), y: 0 };
    const length = distance(from, target);
    if (length < 27) continue;

    const next = interpolate(from, target, Math.min(1, 345 / length));
    if (clearPath(layout, from, next)) return next;
  }

  return nearbyDetour(layout, from);
}
