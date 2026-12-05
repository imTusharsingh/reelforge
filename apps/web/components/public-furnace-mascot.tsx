"use client";

import { useEffect, useId, useRef, type JSX } from "react";
import { FurnaceCursorFire } from "./public-furnace-cursor";
import { furnaceShots } from "./public-furnace-volley";
import { mountFurnaceMascot } from "./public-furnace-motion";
import styles from "./public-furnace-mascot.module.css";

export function PublicFurnaceMascot({ visible }: { visible: boolean }): JSX.Element {
  const stage = useRef<HTMLDivElement>(null);
  const mascot = useRef<HTMLButtonElement>(null);

  useEffect((): (() => void) | undefined => {
    if (!visible || !mascot.current || !stage.current) return;
    return mountFurnaceMascot(stage.current, mascot.current);
  }, [visible]);

  return (
    <div
      ref={stage}
      className={styles.stage}
      data-furnace-stage=""
      data-powered={visible}
      aria-hidden={visible ? undefined : true}
      inert={!visible}
    >
      <button
        ref={mascot}
        type="button"
        className={styles.mascot}
        data-furnace-mascot=""
        data-mascot-mood="idle"
        data-mascot-motion="idle"
        aria-label="Furnace mascot"
        title="Stoke the fire, or grab and toss"
      >
        <FurnaceDoodle />
      </button>
      <FurnaceCursorFire />
    </div>
  );
}

function FurnaceDoodle(): JSX.Element {
  const heat = useId();
  const enamel = useId();

  return (
    <svg
      viewBox="0 0 96 96"
      aria-hidden="true"
      focusable="false"
      className={styles.doodle}
      data-furnace-art="enamel"
    >
      <defs>
        <linearGradient id={heat} x1="0" x2="0.3" y1="1" y2="0">
          <stop stopColor="#ffd068" />
          <stop offset="0.52" stopColor="#ff9c49" />
          <stop offset="1" stopColor="#ed5137" />
        </linearGradient>
        <linearGradient id={enamel} x1="0" x2="0.65" y1="0" y2="1">
          <stop stopColor="#ff9763" />
          <stop offset="1" stopColor="#be4936" />
        </linearGradient>
      </defs>
      <PowerGlow />
      <ellipse className={styles.shadow} cx="47" cy="88" rx="28" ry="5" fill="#100b11" />
      <path
        className={styles.leftFoot}
        d="m29 77-2 9h14l1-10"
        fill="#644041"
        stroke="#29181e"
        strokeWidth="3"
        strokeLinejoin="round"
      />
      <path
        className={styles.rightFoot}
        d="m55 77 2 9h13l-3-10"
        fill="#644041"
        stroke="#29181e"
        strokeWidth="3"
        strokeLinejoin="round"
      />
      <g className={styles.flame} fill={`url(#${heat})`} data-furnace-flame="">
        <path d="M28 36q-8-7-5-15 4 5 8 4-1-7 8-12 8-5 9-12 7 5 9 15 3 1 6-4 1 6 6 11 8 8 0 15H31Z" />
        <path d="M38 35q-5-5 1-11 5-4 8-11 6 5 7 13 4 1 6-3 5 6 1 12Z" fill="#ffe7a0" />
        <path d="M46 35q-2-3 3-8 5 4 4 8Z" fill="#fff6c7" />
      </g>
      <FlameBurst />
      <FurnaceBody enamel={enamel} />
      <FurnaceHands />
      <FurnaceAccents />
      <g className={styles.fireball} data-furnace-fireball="">
        <g className={styles.fireballShape}>
          <path d="M48 24c-5 .2-8 3-12 2 2 5 7 8 12 8 4 0 6-2 6-5s-2-5-6-5Z" fill="#ed6748" />
          <circle cx="48" cy="29" r="3.4" fill="#ffb75d" />
          <circle cx="49" cy="28" r="1.6" fill="#fff1bb" />
        </g>
      </g>
    </svg>
  );
}

function FlameBurst(): JSX.Element {
  const ember = useId();
  return (
    <g className={styles.burst} data-furnace-burst="">
      <defs>
        <g id={ember}>
          <path d="M-12 1q5 0 8-4 5-6 10-1 5 4 0 9-4 4-11-1Z" fill="#ff7445" />
          <path d="M-7 1q3 0 6-4 4-3 7 1 2 4-1 6-4 2-8-1Z" fill="#ffb34f" />
          <circle cx="3" cy="0" r="2.5" fill="#fff3b7" />
          <circle cx="-13" cy="4" r="1.15" fill="#fca262" />
        </g>
      </defs>
      {furnaceShots.map((index) => (
        <g key={index} className={styles.projectile} data-furnace-projectile="">
          <use href={`#${ember}`} className={styles.projectileFlight} />
        </g>
      ))}
    </g>
  );
}

function FurnaceHands(): JSX.Element {
  return (
    <g className={styles.body}>
      <FurnaceHand side="left" />
      <FurnaceHand side="right" />
    </g>
  );
}

function FurnaceHand({ side }: { side: "left" | "right" }): JSX.Element {
  return (
    <g
      data-furnace-hand={side}
      transform={side === "left" ? "translate(96 0) scale(-1 1)" : undefined}
    >
      <path
        d="M67 65 Q78 67 80 72"
        fill="none"
        stroke="#a65545"
        strokeWidth="5"
        strokeLinecap="round"
      />
      <g data-furnace-mitt="" transform="translate(80 72)">
        <path d="M-4-3 2-4 5-1 4 4-2 5-5 2Z" fill="#ff9d69" stroke="#633039" strokeWidth="1.4" />
        <g className={styles.heldEmber} data-furnace-pickup="">
          <path d="M-4-5q-3-4 1-6 2-2 3-5 6 6 4 10-3 3-8 1Z" fill="#ff9951" />
          <circle cx="0" cy="-8" r="2" fill="#fff0a8" />
        </g>
      </g>
    </g>
  );
}

function PowerGlow(): JSX.Element {
  const glow = useId();
  return (
    <g className={styles.powerGlow} data-furnace-power-glow="">
      <defs>
        <radialGradient id={glow}>
          <stop stopColor="#ffdf8d" stopOpacity="0.83" />
          <stop offset="0.39" stopColor="#ff843e" stopOpacity="0.47" />
          <stop offset="1" stopColor="#f45136" stopOpacity="0" />
        </radialGradient>
      </defs>
      <ellipse cx="47" cy="36" rx="46" ry="44" fill={`url(#${glow})`} />
    </g>
  );
}

function FurnaceBody({ enamel }: { enamel: string }): JSX.Element {
  return (
    <g
      className={styles.body}
      data-furnace-shell=""
      stroke="#321e24"
      strokeWidth="3"
      strokeLinejoin="round"
    >
      <path d="M29 63h38l4 12-5 7H29l-5-7Z" fill="#744640" />
      <FurnaceWindow />
      <path d="M29 32h35l11 9v18l-8 9H26l-8-9V42Z" fill={`url(#${enamel})`} />
      <path d="M29 37h33l7 6v14l-6 6H30l-6-6V44Z" fill="#ffe0a9" stroke="#ae5339" strokeWidth="2" />
      <path d="M29 44l4-4h15" fill="none" stroke="#fff2cd" strokeWidth="2" strokeLinecap="round" />
      <path d="M75 46h4v11h-4" fill="#9f6759" strokeWidth="2" />
      <FurnaceFace />
    </g>
  );
}

function FurnaceWindow(): JSX.Element {
  return (
    <g data-furnace-window="">
      <path
        d="M40 78v-4a8 8 0 0 1 16 0v4l-2 2H42Z"
        fill="#b66b4b"
        stroke="#321e24"
        strokeWidth="1.6"
      />
      <path
        d="M42.5 78v-4a5.5 5.5 0 1 1 11 0v4Z"
        fill="#47252b"
        stroke="#f7ae72"
        strokeWidth="1.25"
      />
      <path
        d="M44.5 77q-1.5-2 1.5-4l2-3q3 3 2 4 1.5 0 2-1 1.2 2-.5 4Z"
        fill="#ff9a51"
        stroke="none"
      />
      <path d="M47 77q-1-1 1-3 2 1 1 3Z" fill="#ffdf8a" stroke="none" />
    </g>
  );
}

function FurnaceFace(): JSX.Element {
  return (
    <g stroke="#4b292a" strokeLinecap="round" strokeWidth="1.8" fill="none">
      <path d="M30 55h3m28 0h3" stroke="#e9826a" strokeWidth="3.7" />
      <g className={styles.expression} data-furnace-expression="neutral">
        <path d="M37 48v5m19-5v5m-13 1q4 5 8 0" />
      </g>
      <g className={styles.expression} data-furnace-expression="angry">
        <path d="m33 44 6 2m20-2-6 2M37 48v5m19-5v5m-13 5q4-3 8 0" />
      </g>
      <g className={styles.expression} data-furnace-expression="delighted">
        <path d="M34 51q3-6 6 0m13 0q3-6 6 0" />
        <path d="M42 54h10q-5 10-10 0Z" fill="#4b292a" strokeLinejoin="round" />
        <path d="M46 58h2" stroke="#f08e76" strokeWidth="1.4" />
      </g>
      <g className={styles.expression} data-furnace-expression="curious">
        <path d="M34 45q3-4 6-1m13 2q3-1 6 1M37 48v4m19-3v3" />
        <circle cx="48" cy="55.5" r="2.1" />
      </g>
      <g className={styles.expression} data-furnace-expression="sleepy">
        <path d="M34 49q3 4 6 0m13 0q3 4 6 0" />
        <ellipse cx="47" cy="56" rx="2.8" ry="2.1" fill="#4b292a" />
      </g>
    </g>
  );
}

function FurnaceAccents(): JSX.Element {
  return (
    <>
      <ellipse className={styles.hearth} cx="48" cy="87" rx="30" ry="5" fill="#ff9463" />
      <g className={styles.sparks} fill="#ffbc7b">
        <circle cx="28" cy="30" r="2" />
        <circle cx="43" cy="13" r="1.5" />
        <circle cx="77" cy="17" r="2" />
        <path d="m80 36 2-4 2 4-2 4Z" />
      </g>
      <g className={styles.thought}>
        <circle cx="23" cy="33" r="2" fill="#ffc7a1" />
        <circle cx="18" cy="27" r="3" fill="#ffc7a1" />
        <path d="M17 21a7 7 0 1 1 4-12 5 5 0 0 1 5 8 8 8 0 0 1-9 4Z" fill="#fff0e6" />
        <path
          d="M14 16h.8m3.2 0h.8m3.2 0h.8"
          stroke="#6b4345"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </g>
    </>
  );
}
