"use client";

import { useEffect, useRef, type CSSProperties, type JSX } from "react";
import styles from "./public-home.module.css";

type Ember = { x: number; y: number; r: number; hue: string; alpha: number };
const colors = ["#ffd9a5", "#ffad62", "#fc713e", "#f25332", "#be5746"];
const tau = 2 * Math.PI;

function orbit(index: number, band: number, count: number): Ember {
  const t = (index / count) * tau;
  const noise = Math.sin(index * 91.37 + band * 66.07);
  const radius = 244 + band * 21 + 28 * Math.cos(t * 3 + band * 0.6) + noise * 10;
  const x = Math.cos(t) * radius;
  const y = Math.sin(t) * (0.39 + band * 0.025) * radius;
  const fade = 0.5 + 0.5 * Math.cos(t - 0.9);
  return {
    x: Math.round(700 + x * 0.85 + y * 0.55),
    y: Math.round(320 - x * 0.55 + y * 0.85),
    r: Number((0.65 + Math.abs(noise) * (1.5 + fade)).toFixed(2)),
    hue: colors[(index + band * 2) % colors.length]!,
    alpha: Number((0.18 + fade * 0.56).toFixed(2)),
  };
}

const outer = Array.from({ length: 222 }, (_, i) => orbit(i % 74, Math.floor(i / 74), 74));
const inner = Array.from({ length: 96 }, (_, i) => orbit(i % 48, Math.floor(i / 48) + 3, 48));
const sparks = Array.from({ length: 76 }, (_, i): Ember => ({
  x: (i * 7919) % 1400,
  y: 60 + ((i * 1979) % 620),
  r: i % 9 === 0 ? 1.8 : 0.8,
  hue: colors[i % colors.length]!,
  alpha: i % 9 === 0 ? 0.52 : 0.22,
}));

function Dots({ dots }: { dots: readonly Ember[] }): JSX.Element {
  return (
    <>
      {dots.map(({ x, y, r, hue, alpha }, index) => (
        <circle key={index} cx={x} cy={y} r={r} fill={hue} opacity={alpha} />
      ))}
    </>
  );
}

const liftSparks = Array.from({ length: 18 }, (_, index): CSSProperties => ({
  insetInlineStart: `${3 + ((index * 37) % 94)}%`,
  insetBlockStart: `${18 + ((index * 17) % 66)}%`,
  animationDelay: `${(index % 6) * 140}ms`,
}));

function RisingSparks(): JSX.Element {
  return (
    <div className={styles.risingSparks} data-rising-sparks="">
      {liftSparks.map((style, index) => (
        <span key={index} style={style} />
      ))}
    </div>
  );
}

export function EmberField(): JSX.Element {
  const field = useRef<HTMLDivElement>(null);
  useEffect(() => (field.current ? bindEmberMotion(field.current) : undefined), []);

  return (
    <div className={styles.embers} ref={field} data-ember-field="" aria-hidden="true">
      <svg viewBox="0 0 1400 740" preserveAspectRatio="xMidYMid slice" role="presentation">
        <g className={styles.distantEmbers}>
          <Dots dots={sparks} />
        </g>
        <g className={styles.emberTrail} data-ember-orbit="">
          <path d="M-65 573C146 740 393 627 579 500S900 277 1450 267" />
          <path d="M-65 604C148 711 363 660 577 525S959 265 1450 320" />
          <path d="M-65 647C182 688 377 734 601 580S1020 302 1450 405" />
          <Dots dots={outer} />
        </g>
        <g className={styles.emberCoil}>
          <Dots dots={inner} />
          <g className={styles.reel} transform="translate(700 354) scale(.72) rotate(-24)">
            <circle r="146" />
            <circle r="127" strokeDasharray="2 9" />
            <circle r="24" />
            {[0, 72, 144, 216, 288].map((angle) => (
              <ellipse key={angle} transform={`rotate(${angle})`} cx="0" cy="-75" rx="30" ry="41" />
            ))}
          </g>
        </g>
      </svg>
      <RisingSparks />
      <div className={styles.heatGlow} data-hero-glow="" />
    </div>
  );
}

function bindEmberMotion(field: HTMLDivElement): () => void {
  if (typeof window.matchMedia !== "function") return () => undefined;
  const hero = field.parentElement;
  if (!hero) return () => undefined;
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const fine = window.matchMedia("(hover: hover) and (pointer: fine)");
  let frame = 0;
  let x = 0;
  let y = 0;
  let heat = false;
  const paint = (): void => {
    frame = 0;
    const lift = Math.min(1, Math.max(0, -hero.getBoundingClientRect().top / hero.offsetHeight));
    field.style.setProperty("--heat-x", `${(x / 76 + 0.5) * 100}%`);
    field.style.setProperty("--heat-y", `${(y / 46 + 0.5) * 100}%`);
    field.style.setProperty("--heat-opacity", heat && !reduced.matches ? "1" : "0");
    field.style.setProperty("--ember-x", reduced.matches ? "0px" : `${x}px`);
    field.style.setProperty("--ember-y", reduced.matches ? "0px" : `${y}px`);
    field.style.setProperty("--ember-scroll", reduced.matches ? "0px" : `${lift * -105}px`);
  };
  const schedule = (): void => {
    if (!frame) frame = window.requestAnimationFrame(paint);
  };
  const reset = (): void => {
    x = 0;
    y = 0;
    heat = false;
    schedule();
  };
  const pointer = (event: PointerEvent): void => {
    if (!fine.matches || reduced.matches || event.pointerType !== "mouse") return;
    const box = hero.getBoundingClientRect();
    if (!box.width || !box.height) return;
    x = ((event.clientX - box.left) / box.width - 0.5) * 76;
    y = ((event.clientY - box.top) / box.height - 0.5) * 46;
    heat = true;
    schedule();
  };
  hero.addEventListener("pointermove", pointer, { passive: true });
  hero.addEventListener("pointerleave", reset);
  window.addEventListener("scroll", schedule, { passive: true });
  reduced.addEventListener("change", reset);
  fine.addEventListener("change", reset);
  schedule();
  return (): void => {
    window.cancelAnimationFrame(frame);
    hero.removeEventListener("pointermove", pointer);
    hero.removeEventListener("pointerleave", reset);
    window.removeEventListener("scroll", schedule);
    reduced.removeEventListener("change", reset);
    fine.removeEventListener("change", reset);
  };
}
