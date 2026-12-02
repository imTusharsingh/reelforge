import { clamp, type Point } from "./public-furnace-geometry";

export const furnaceShots = [0, 1, 2, 3, 4] as const;
const cadence = 420;
const release = 250;
const flightTime = 920;
const cursorGlowTime = 790;

type Side = "left" | "right";
type Hand = { arm: SVGPathElement; mitt: SVGGElement; ember: SVGGElement };
type Shot = {
  element: SVGGElement;
  side?: Side;
  flight?: { since: number; origin: Point; end: Point; previous: Point; length: number };
};

const neutral = { x: 80, y: 72 };
const crown = { x: 59, y: 26 };
const reach = { x: 83, y: 52 };

function mixture(a: Point, b: Point, t: number): Point {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

function touches(cursor: Point, before: Point, after: Point): boolean {
  const dx = after.x - before.x;
  const dy = after.y - before.y;
  const t = clamp(
    ((cursor.x - before.x) * dx + (cursor.y - before.y) * dy) / (dx * dx + dy * dy || 1),
    0,
    1,
  );
  const nearest = mixture(before, after, t);
  return Math.hypot(cursor.x - nearest.x, cursor.y - nearest.y) <= 13;
}

function readHand(mascot: HTMLElement, side: Side): Hand | null {
  const hand = mascot.querySelector(`[data-furnace-hand="${side}"]`);
  const arm = hand?.querySelector<SVGPathElement>("path");
  const mitt = hand?.querySelector<SVGGElement>("[data-furnace-mitt]");
  const ember = hand?.querySelector<SVGGElement>("[data-furnace-pickup]");
  return arm && mitt && ember ? { arm, mitt, ember } : null;
}

export class FurnaceVolley {
  private readonly shots: Shot[];
  private readonly hands: Record<Side, Hand | null>;
  private frame = 0;
  private glowUntil = 0;
  private hand: Side | null = null;

  constructor(
    private readonly mascot: HTMLElement,
    private readonly stage: HTMLElement,
  ) {
    this.shots = [...mascot.querySelectorAll<SVGGElement>("[data-furnace-projectile]")].map(
      (element) => ({ element }),
    );
    this.hands = { left: readHand(mascot, "left"), right: readHand(mascot, "right") };
  }

  start(target: () => Point): void {
    this.stop();
    this.mascot.setAttribute("data-mascot-burst", "");
    const started = performance.now();

    const frame = (now: number): void => {
      const elapsed = now - started;
      const cursor = target();
      const box = this.mascot.getBoundingClientRect();

      this.shots.forEach((shot, index) => {
        this.updateShot(shot, elapsed - index * cadence, now, cursor, box);
      });

      this.updateCursorGlow(now, cursor);
      this.frame = requestAnimationFrame(frame);
    };

    this.frame = requestAnimationFrame(frame);
  }

  stop(): void {
    if (!this.mascot.hasAttribute("data-mascot-burst")) return;

    cancelAnimationFrame(this.frame);
    this.mascot.removeAttribute("data-mascot-burst");
    this.glowUntil = 0;
    this.updateCursorGlow(0, neutral);
    this.drawHands(null, neutral, false);
    for (const shot of this.shots) {
      delete shot.side;
      delete shot.flight;
      shot.element.removeAttribute("data-volley-fired");
      shot.element.removeAttribute("data-shot-spent");
      shot.element.removeAttribute("transform");
      shot.element.style.removeProperty("--shot-travel");
      shot.element.style.removeProperty("--shot-alpha");
    }
  }

  private updateShot(shot: Shot, age: number, now: number, cursor: Point, box: DOMRect): void {
    if (age < 0) return;

    if (age < cadence) {
      shot.side ??= cursor.x < box.left + box.width * 0.5 ? "left" : "right";
      this.animateHand(shot.side, age);
    }

    if (age < release || shot.element.hasAttribute("data-shot-spent")) return;

    if (!shot.flight && shot.side) this.fire(shot, shot.side, box, cursor, now);
    if (shot.flight) this.fly(shot, shot.flight, now, cursor);
  }

  private animateHand(side: Side, age: number): void {
    if (age < 135) {
      this.drawHands(side, mixture(neutral, crown, age / 135), age >= 115);
    } else if (age < release) {
      this.drawHands(side, mixture(crown, reach, (age - 135) / (release - 135)), true);
    } else {
      this.drawHands(side, mixture(reach, neutral, clamp((age - release) / 140, 0, 1)), false);
    }
  }

  private drawHands(side: Side | null, position: Point, holding: boolean): void {
    if (this.hand && this.hand !== side) this.drawHand(this.hand, neutral, false);
    if (side) this.drawHand(side, position, holding);
    this.hand = side;
  }

  private drawHand(side: Side, { x, y }: Point, holding: boolean): void {
    const hand = this.hands[side];
    if (!hand) return;
    hand.arm.setAttribute("d", `M67 65 Q${(67 + x) / 2 + 6} ${(65 + y) / 2} ${x} ${y}`);
    hand.mitt.setAttribute("transform", `translate(${x} ${y})`);
    hand.ember.toggleAttribute("data-held-ember", holding);
  }

  private fire(shot: Shot, side: Side, box: DOMRect, cursor: Point, now: number): void {
    const handX = side === "left" ? 96 - reach.x : reach.x;
    const density = Math.max(box.width, 1) / 96;
    const origin = { x: box.left + handX * density, y: box.top + reach.y * density };
    const angle = Math.atan2(cursor.y - origin.y, cursor.x - origin.x);
    const length = clamp(Math.hypot(cursor.x - origin.x, cursor.y - origin.y) / density, 45, 300);
    const end = {
      x: origin.x + Math.cos(angle) * length * density,
      y: origin.y + Math.sin(angle) * length * density,
    };
    shot.flight = { since: now, origin, end, previous: origin, length };
    shot.element.setAttribute(
      "transform",
      `translate(${handX} ${reach.y}) rotate(${(angle * 180) / Math.PI})`,
    );
    shot.element.setAttribute("data-volley-fired", "");
  }

  private fly(shot: Shot, flight: NonNullable<Shot["flight"]>, now: number, cursor: Point): void {
    const t = clamp((now - flight.since) / flightTime, 0, 1);
    const here = mixture(flight.origin, flight.end, t);
    const hit = t > 0.04 && touches(cursor, flight.previous, here);
    if (t === 1 || hit) {
      shot.element.setAttribute("data-shot-spent", "");
      if (hit) this.glowUntil = now + cursorGlowTime;
      return;
    }

    flight.previous = here;
    shot.element.style.setProperty("--shot-travel", `${flight.length * t}px`);
    shot.element.style.setProperty("--shot-alpha", String(Math.min(1, t * 8, (1 - t) * 5)));
  }

  private updateCursorGlow(now: number, cursor: Point): void {
    const lit = now < this.glowUntil;
    this.stage.toggleAttribute("data-furnace-cursor-lit", lit);
    if (lit) {
      const { left, top } = this.stage.getBoundingClientRect();
      this.stage.style.setProperty("--cursor-fire-x", `${cursor.x - left}px`);
      this.stage.style.setProperty("--cursor-fire-y", `${cursor.y - top}px`);
    }
  }
}
