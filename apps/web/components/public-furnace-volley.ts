import { clamp, type Point } from "./public-furnace-geometry";

export const furnaceShots = [0, 1, 2, 3, 4] as const;

export class FurnaceVolley {
  private readonly shots: SVGGElement[];
  private timers: number[] = [];

  constructor(private readonly mascot: HTMLElement) {
    this.shots = [...mascot.querySelectorAll<SVGGElement>("[data-furnace-projectile]")];
  }

  start(target: () => Point): void {
    this.stop();
    this.mascot.setAttribute("data-mascot-burst", "");
    this.timers = this.shots.map((shot, index) =>
      window.setTimeout((): void => this.fire(shot, target()), index * 220),
    );
  }

  stop(): void {
    if (!this.mascot.hasAttribute("data-mascot-burst")) return;

    this.timers.forEach((timer) => window.clearTimeout(timer));
    this.timers = [];
    this.mascot.removeAttribute("data-mascot-burst");
    for (const shot of this.shots) {
      shot.removeAttribute("data-volley-fired");
      shot.style.removeProperty("--shot-angle");
      shot.style.removeProperty("--shot-distance");
    }
  }

  private fire(shot: SVGGElement, target: Point): void {
    const { left, top, width, height } = this.mascot.getBoundingClientRect();
    const dx = target.x - (left + width * 0.5);
    const dy = target.y - (top + height * (28 / 96));
    const distance = clamp((Math.hypot(dx, dy) * 96) / Math.max(width, 1), 30, 126);

    shot.style.setProperty("--shot-angle", `${Math.atan2(dy, dx)}rad`);
    shot.style.setProperty("--shot-distance", `${distance}px`);
    shot.setAttribute("data-volley-fired", "");
  }
}
