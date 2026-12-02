type Point = { x: number; y: number };
type Bounds = { left: number; right: number; top: number; bottom: number };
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

const center = { x: 0, y: 0 };

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function pointer(event: PointerEvent): Point {
  return { x: event.clientX, y: event.clientY };
}

class FurnaceMotion {
  private readonly listeners = new AbortController();
  private readonly reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  private position = center;
  private frame = 0;
  private wander = 0;
  private flare = 0;
  private drag: Drag | null = null;
  private suppressClick = false;

  constructor(
    private readonly stage: HTMLElement,
    private readonly button: HTMLButtonElement,
  ) {
    const options = { signal: this.listeners.signal };
    button.addEventListener("pointerdown", this.grab, options);
    button.addEventListener("pointermove", this.move, options);
    button.addEventListener("pointerup", this.release, options);
    button.addEventListener("pointercancel", this.cancel, options);
    button.addEventListener("lostpointercapture", this.cancel, options);
    button.addEventListener("click", this.stoke, options);
    button.addEventListener("focus", this.parkOnKeyboardFocus, options);
    window.addEventListener("resize", this.park, options);
    document.addEventListener("visibilitychange", this.park, options);
    this.reduced.addEventListener("change", this.park, options);
    if (!this.reduced.matches && !document.hidden) {
      this.wander = window.setTimeout(this.patrol, 550);
    }
  }

  destroy(): void {
    this.listeners.abort();
    this.park();
    window.clearTimeout(this.flare);
    this.button.dataset.mascotMood = "idle";
  }

  private setPosition(position: Point): void {
    this.position = position;
    this.button.style.setProperty("--furnace-x", `${position.x}px`);
    this.button.style.setProperty("--furnace-y", `${position.y}px`);
  }

  private setMotion(motion: Motion): void {
    this.button.dataset.mascotMotion = motion;
  }

  private stopTravel(): void {
    window.clearTimeout(this.wander);
    window.cancelAnimationFrame(this.frame);
    this.setMotion("idle");
  }

  private readonly park = (): void => {
    const drag = this.drag;
    this.drag = null;
    if (drag && this.button.hasPointerCapture(drag.id)) {
      this.button.releasePointerCapture(drag.id);
    }
    this.stopTravel();
    this.setPosition(center);
  };

  private readonly parkOnKeyboardFocus = (): void => {
    if (this.button.matches(":focus-visible") && !this.drag) this.park();
  };

  private readonly patrol = (): void => {
    const width = this.stage.clientWidth;
    const lane = width < 560 ? Math.min(28, width * 0.06) : Math.min(128, width * 0.14);
    const step = 0.5 + Math.random() * 0.5;
    this.walk({ x: -lane * step, y: -Math.random() * 6 }, 1_050);
    this.wander = window.setTimeout((): void => {
      this.walk(center, 1_300);
    }, 1_440);
  };

  private walk(target: Point, length: number): void {
    const start = this.position;
    const since = performance.now();
    this.setMotion("walking");

    const animate = (now: number): void => {
      const progress = clamp((now - since) / length, 0, 1);
      const t = progress * progress * (3 - 2 * progress);
      this.setPosition({
        x: start.x + (target.x - start.x) * t,
        y: start.y + (target.y - start.y) * t,
      });
      if (progress < 1) {
        this.frame = requestAnimationFrame(animate);
      } else {
        this.setMotion("idle");
      }
    };

    this.frame = requestAnimationFrame(animate);
  }

  private bounds(): Bounds {
    const { button, stage } = this;
    const rect = stage.getBoundingClientRect();
    const { offsetTop, offsetLeft, offsetWidth, offsetHeight } = button;
    const bottom = stage.clientHeight - offsetTop - offsetHeight - 8;
    const visibleTop = Math.max(8, -rect.top + 8) - offsetTop;
    const visibleBottom = window.innerHeight - rect.top - offsetTop - offsetHeight - 8;
    // Use the visible part of the hero, while retaining the original park point.
    return {
      left: 8 - offsetLeft,
      right: stage.clientWidth - offsetLeft - offsetWidth - 8,
      top: Math.min(visibleTop, 0),
      bottom: Math.max(0, Math.min(bottom, visibleBottom)),
    };
  }

  private readonly grab = (event: PointerEvent): void => {
    if (event.button !== 0 || this.drag || !event.isPrimary) return;
    const at = pointer(event);
    this.stopTravel();
    this.suppressClick = false;
    this.drag = {
      id: event.pointerId,
      start: at,
      origin: this.position,
      previous: at,
      time: event.timeStamp,
      velocity: center,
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

    const bounds = this.bounds();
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
    if (!drag.moved) return;
    if (this.reduced.matches) {
      this.park();
      return;
    }

    const recent = event.timeStamp - drag.time < 95;
    if (recent && Math.hypot(drag.velocity.x, drag.velocity.y) > 0.12) {
      this.throwMascot(drag.velocity);
    } else {
      this.walk(center, 430);
    }
  };

  private readonly cancel = (event: PointerEvent): void => {
    if (this.drag?.id === event.pointerId) {
      this.suppressClick = this.drag.moved;
      this.park();
    }
  };

  private throwMascot(velocity: Point): void {
    const { left, right, top, bottom } = this.bounds();
    const started = performance.now();
    let previous = started;
    let { x: vx, y: vy } = velocity;
    this.setMotion("thrown");
    this.button.style.setProperty("--furnace-tumble", vx > 0 ? "19deg" : "-19deg");

    const animate = (now: number): void => {
      const dt = clamp(now - previous, 0, 40);
      previous = now;
      const x = this.position.x + vx * dt;
      const y = this.position.y + vy * dt;
      this.setPosition({ x: clamp(x, left, right), y: clamp(y, top, bottom) });
      if (x < left || x > right) vx *= -0.48;
      if (y < top || y > bottom) vy *= -0.48;
      const friction = 0.993 ** dt;
      vx *= friction;
      vy *= friction;

      if (now - started < 530) {
        this.frame = requestAnimationFrame(animate);
      } else {
        this.walk(center, 540);
      }
    };

    this.frame = requestAnimationFrame(animate);
  }

  private readonly stoke = (event: MouseEvent): void => {
    if (event.detail !== 0 && this.suppressClick) {
      this.suppressClick = false;
      return;
    }

    this.stopTravel();
    window.clearTimeout(this.flare);
    this.button.dataset.mascotMood = "angry";
    this.flare = window.setTimeout((): void => {
      this.button.dataset.mascotMood = "idle";
      if (!this.drag && this.button.dataset.mascotMotion === "idle") this.park();
    }, 1_100);
  };
}

export function mountFurnaceMascot(stage: HTMLElement, button: HTMLButtonElement): () => void {
  const motion = new FurnaceMotion(stage, button);
  return (): void => motion.destroy();
}
