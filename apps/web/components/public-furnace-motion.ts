import { FurnaceVolley } from "./public-furnace-volley";
import {
  clamp,
  clear,
  distance,
  floorNear,
  home,
  interpolate,
  measure,
  roamingTarget,
  type FurnaceLayout,
  type Point,
} from "./public-furnace-geometry";

type Motion = "idle" | "walking" | "dragging" | "thrown";
type Drag = {
  id: number;
  start: Point;
  origin: Point;
  previous: Point;
  time: number;
  velocity: Point;
  moved: boolean;
};

const moods = ["idle", "sitting", "thinking", "delighted", "curious", "sleepy", "angry"] as const;
type Mood = (typeof moods)[number];

function pointer(event: PointerEvent): Point {
  return { x: event.clientX, y: event.clientY };
}

class FurnaceMotion {
  private readonly listeners = new AbortController();
  private readonly reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  private layout: FurnaceLayout;
  private readonly volley: FurnaceVolley;
  private position = home;
  private cursor = home;
  private motion: Motion = "idle";
  private frame = 0;
  private wait = 0;
  private reaction = 0;
  private drag: Drag | null = null;
  private hovering = false;
  private viewportWidth = window.innerWidth;
  private suppressClick = false;

  constructor(
    private readonly stage: HTMLElement,
    private readonly button: HTMLButtonElement,
  ) {
    this.layout = measure(stage, button);
    this.volley = new FurnaceVolley(button, stage);
    const options = { signal: this.listeners.signal };
    button.addEventListener("pointerdown", this.grab, options);
    button.addEventListener("pointermove", this.move, options);
    button.addEventListener("pointerup", this.release, options);
    button.addEventListener("pointercancel", this.cancel, options);
    button.addEventListener("lostpointercapture", this.cancel, options);
    button.addEventListener("pointerenter", this.hover, options);
    button.addEventListener("pointerleave", this.leave, options);
    button.addEventListener("click", this.stoke, options);
    button.addEventListener("focus", this.focus, options);
    button.addEventListener("blur", this.resume, options);
    window.addEventListener("pointermove", this.trackPointer, { ...options, passive: true });
    window.addEventListener("resize", this.onResize, options);
    window.visualViewport?.addEventListener("resize", this.onResize, options);
    const passive = { ...options, passive: true };
    window.addEventListener("touchmove", this.pauseRoaming, passive);
    window.addEventListener("wheel", this.pauseRoaming, passive);
    window.addEventListener("scroll", this.onScroll, passive);
    document.addEventListener("visibilitychange", this.reset, options);
    this.reduced.addEventListener("change", this.reset, options);
    const { left, right, top, bottom } = this.layout.bounds;
    const saved = {
      x: clamp(Number.parseFloat(button.style.getPropertyValue("--furnace-x")) || 0, left, right),
      y: clamp(Number.parseFloat(button.style.getPropertyValue("--furnace-y")) || 0, top, bottom),
    };
    this.setMood("idle");
    this.setPosition(clear(this.layout, saved) ? saved : floorNear(this.layout, saved.x));
    this.schedule(1_350);
  }

  destroy(): void {
    this.listeners.abort();
    this.stop();
    this.clearDrag();
  }

  private setPosition(position: Point): void {
    this.position = position;
    this.button.style.setProperty("--furnace-x", `${position.x}px`);
    this.button.style.setProperty("--furnace-y", `${position.y}px`);
    // Leave the art visible, but let clicks through when a control moves under it.
    this.button.toggleAttribute("data-mascot-covered", !this.drag && !clear(this.layout, position));
    this.button.toggleAttribute("data-mascot-hearth", Math.abs(position.x) < 5 && position.y === 0);
  }

  private setMotion(motion: Motion): void {
    if (motion === this.motion) return;
    if (this.motion === "walking") {
      this.button.style.removeProperty("--furnace-left-step");
      this.button.style.removeProperty("--furnace-right-step");
    }
    if (this.motion === "thrown") this.button.style.removeProperty("--furnace-tumble");
    this.motion = motion;
    this.button.dataset.mascotMotion = motion;
  }

  private setMood(mood: Mood): void {
    this.volley.stop();
    this.button.removeAttribute("data-mascot-volley");
    this.button.dataset.mascotMood = mood;
  }

  private stop(): void {
    window.clearTimeout(this.wait);
    window.clearTimeout(this.reaction);
    window.cancelAnimationFrame(this.frame);
    this.reaction = 0;
    this.volley.stop();
    this.button.removeAttribute("data-mascot-volley");
    this.setMotion("idle");
  }

  private readonly trackPointer = (event: PointerEvent): void => {
    if (
      event.isPrimary &&
      (this.motion === "thrown" || this.button.hasAttribute("data-mascot-burst"))
    ) {
      this.cursor = pointer(event);
    }
  };

  private clearDrag(): void {
    const drag = this.drag;
    this.drag = null;
    if (drag && this.button.hasPointerCapture(drag.id)) this.button.releasePointerCapture(drag.id);
  }

  private readonly reset = (): void => {
    this.stop();
    this.clearDrag();
    this.hovering = false;
    this.layout = measure(this.stage, this.button);
    this.setMood("idle");
    this.setPosition(floorNear(this.layout, 0));
    this.schedule(1_300);
  };

  private refresh(): void {
    const before = this.layout.anchor;
    this.layout = measure(this.stage, this.button);
    const { anchor, bounds } = this.layout;
    this.setPosition({
      x: clamp(this.position.x + before.x - anchor.x, bounds.left, bounds.right),
      y: clamp(this.position.y + before.y - anchor.y, bounds.top, bounds.bottom),
    });
  }

  private readonly onScroll = (): void => {
    this.pauseRoaming();
    this.refresh();
  };

  private readonly pauseRoaming = (): void => {
    if (this.motion === "walking") {
      window.cancelAnimationFrame(this.frame);
      this.setMotion("idle");
    }
    if (this.motion === "idle" && !this.reaction) this.schedule(1_000);
  };

  private readonly onResize = (): void => {
    const width = window.innerWidth;
    if (width !== this.viewportWidth) {
      this.viewportWidth = width;
      this.reset();
      return;
    }

    // A mobile address-bar transition can send resize during a swipe.
    // Keep the last screen point instead of treating it as a fresh layout.
    this.pauseRoaming();
    this.refresh();
  };

  private canRoam(): boolean {
    return (
      !this.reduced.matches &&
      !document.hidden &&
      !this.hovering &&
      !this.drag &&
      !this.button.matches(":focus-visible")
    );
  }

  private schedule(delay: number): void {
    window.clearTimeout(this.wait);
    if (this.canRoam()) this.wait = window.setTimeout(this.roam, delay);
  }

  private readonly resume = (): void => {
    if (this.motion === "idle" && !this.reaction) this.schedule(1_100);
  };

  private readonly hover = (event: PointerEvent): void => {
    if (event.pointerType !== "mouse") return;
    this.hovering = true;
    if (this.motion === "walking") this.stop();
  };

  private readonly leave = (event: PointerEvent): void => {
    if (event.pointerType !== "mouse") return;
    this.hovering = false;
    this.resume();
  };

  private readonly focus = (): void => {
    if (this.button.matches(":focus-visible") && this.motion === "walking") this.stop();
  };

  private readonly roam = (): void => {
    if (!this.canRoam()) return;
    this.refresh();
    const next = roamingTarget(this.layout, this.position);

    if (next) {
      this.setMood("idle");
      this.walk(next);
    } else {
      this.rest();
    }
  };

  private rest(): void {
    this.setMotion("idle");
    const atHearth = this.button.hasAttribute("data-mascot-hearth");
    const mood =
      atHearth && Math.random() < 0.6 ? "sitting" : moods[Math.floor(Math.random() * moods.length)];
    this.setMood(mood ?? "idle");
    if (this.canRoam() && Math.random() > 0.84) {
      const { left, right } = this.layout.bounds;
      this.button.dataset.mascotVolley = this.position.x > (left + right) / 2 ? "left" : "right";
    }
    this.schedule(720 + Math.random() * 380);
  }

  private walk(target: Point): void {
    const from = this.position;
    const since = performance.now();
    const duration = clamp(distance(from, target) * 9, 520, 3_100);
    this.setMotion("walking");
    let leavingOverlap = !clear(this.layout, from);

    const animate = (now: number): void => {
      const t = clamp((now - since) / duration, 0, 1);
      const next = interpolate(from, target, t * t * (3 - 2 * t));

      if (clear(this.layout, next)) {
        leavingOverlap = false;
      } else if (!leavingOverlap) {
        this.rest();
        return;
      }

      this.setPosition(next);
      if (t < 1) {
        this.stride(now - since, t);
        this.frame = requestAnimationFrame(animate);
      } else {
        this.rest();
      }
    };

    this.frame = requestAnimationFrame(animate);
  }

  private stride(elapsed: number, progress: number): void {
    const tuck = Math.min(1, progress * 10, (1 - progress) * 10);
    const phase = Math.sin((elapsed * Math.PI) / 320);
    this.button.style.setProperty("--furnace-left-step", String(Math.max(0, phase) * tuck));
    this.button.style.setProperty("--furnace-right-step", String(Math.max(0, -phase) * tuck));
  }

  private readonly grab = (event: PointerEvent): void => {
    if (event.button !== 0 || this.drag || !event.isPrimary) return;
    const at = pointer(event);
    this.stop();
    this.setMood("angry");
    this.suppressClick = false;
    this.drag = {
      id: event.pointerId,
      start: at,
      origin: this.position,
      previous: at,
      time: event.timeStamp,
      velocity: home,
      moved: false,
    };
    this.button.setPointerCapture(event.pointerId);
  };

  private readonly move = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag || drag.id !== event.pointerId) return;

    const at = pointer(event);
    const dx = at.x - drag.start.x;
    const dy = at.y - drag.start.y;
    if (!drag.moved && Math.hypot(dx, dy) < 6) return;

    const { bounds } = this.layout;
    const elapsed = Math.max(8, event.timeStamp - drag.time);
    drag.moved = true;
    drag.velocity = {
      x: clamp((at.x - drag.previous.x) / elapsed, -1.6, 1.6),
      y: clamp((at.y - drag.previous.y) / elapsed, -1.6, 1.6),
    };
    drag.previous = at;
    drag.time = event.timeStamp;
    this.setMotion("dragging");
    this.setPosition({
      x: clamp(drag.origin.x + dx, bounds.left, bounds.right),
      y: clamp(drag.origin.y + dy, bounds.top, bounds.bottom),
    });
  };

  private readonly release = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag || drag.id !== event.pointerId) return;

    this.drag = null;
    this.suppressClick = drag.moved;
    if (!drag.moved) {
      this.react("angry", 1_100);
      return;
    }

    if (this.reduced.matches) {
      this.land("angry");
      return;
    }

    this.cursor = pointer(event);
    const recent = event.timeStamp - drag.time < 95;
    this.throwMascot(recent ? drag.velocity : home);
  };

  private readonly cancel = (event: PointerEvent): void => {
    if (this.drag?.id !== event.pointerId) return;
    this.suppressClick = this.drag.moved;
    this.clearDrag();
    this.land("idle");
  };

  private land(mood: Mood, throwsFire = false): void {
    this.setMotion("idle");
    this.refresh();
    this.setPosition(floorNear(this.layout, this.position.x));
    this.react(mood, throwsFire ? 3_650 : 1_350);
    if (throwsFire && !this.reduced.matches) {
      this.volley.start((): Point => this.cursor);
    }
  }

  private throwMascot(velocity: Point): void {
    const start = performance.now();
    let previous = start;
    let { x: vx, y: vy } = velocity;
    this.setMotion("thrown");
    const roll = vx > 0 ? 19 : -19;

    const animate = (now: number): void => {
      const { left, right, top, bottom } = this.layout.bounds;
      const dt = clamp(now - previous, 0, 36);
      previous = now;
      const tumble = Math.sin(Math.PI * clamp((now - start) / 520, 0, 1)) * roll;
      this.button.style.setProperty("--furnace-tumble", `${tumble}deg`);
      vy += dt * 0.006;
      const x = this.position.x + vx * dt;
      const y = this.position.y + vy * dt;
      this.setPosition({ x: clamp(x, left, right), y: clamp(y, top, bottom) });
      if (x < left || x > right) vx *= -0.48;
      if (y < top || y > bottom) vy *= -0.42;
      vx *= 0.997 ** dt;

      if (now - start < 980 && (now - start < 320 || y < bottom || Math.abs(vy) > 0.23)) {
        this.frame = requestAnimationFrame(animate);
      } else {
        this.land("angry", true);
      }
    };

    this.frame = requestAnimationFrame(animate);
  }

  private readonly stoke = (event: MouseEvent): void => {
    if (event.detail !== 0 && this.suppressClick) {
      this.suppressClick = false;
      return;
    }

    this.stop();
    this.react("angry", 1_100);
  };

  private react(mood: Mood, duration: number): void {
    window.clearTimeout(this.reaction);
    this.setMood(mood);
    this.reaction = window.setTimeout((): void => {
      this.reaction = 0;
      this.setMood("idle");
      this.schedule(1_200);
    }, duration);
  }
}

export function mountFurnaceMascot(stage: HTMLElement, button: HTMLButtonElement): () => void {
  const motion = new FurnaceMotion(stage, button);
  return (): void => motion.destroy();
}
