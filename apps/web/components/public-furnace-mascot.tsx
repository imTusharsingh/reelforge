"use client";

import { useEffect, useId, useRef, type JSX } from "react";
import { mountFurnaceMascot } from "./public-furnace-motion";
import styles from "./public-furnace-mascot.module.css";

export function PublicFurnaceMascot(): JSX.Element {
  const stage = useRef<HTMLDivElement>(null);
  const mascot = useRef<HTMLButtonElement>(null);

  useEffect((): (() => void) | undefined => {
    if (!mascot.current || !stage.current) return;
    return mountFurnaceMascot(stage.current, mascot.current);
  }, []);

  return (
    <div ref={stage} className={styles.stage}>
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
    </div>
  );
}

function FurnaceDoodle(): JSX.Element {
  const iron = useId();
  const heat = useId();

  return (
    <svg viewBox="0 0 96 96" aria-hidden="true" focusable="false" className={styles.doodle}>
      <defs>
        <linearGradient id={iron} x2=".85" y2="1">
          <stop stopColor="#73505a" />
          <stop offset=".5" stopColor="#33232b" />
          <stop offset="1" stopColor="#20151a" />
        </linearGradient>
        <linearGradient id={heat} x1="0" x2="0" y1="1" y2="0">
          <stop stopColor="#ffe6a2" />
          <stop offset=".44" stopColor="#ffae6c" />
          <stop offset="1" stopColor="#ff6647" />
        </linearGradient>
      </defs>
      <path className={styles.shadow} d="M20 88q28-9 56 0-28 8-56 0Z" fill="#100b11" />
      <g className={styles.flame} fill={`url(#${heat})`}>
        <path d="M52 34c-10-7-6-16-2-23 1 7 4 10 7 9 1-6 5-9 7-15-1 11 8 19 3 25-3 4-11 5-15 4Z" />
        <path d="M62 30c-5 3-8-3-4-9 1 3 3 4 5 3 3 3 1 5-1 6Z" fill="#fff3bb" />
      </g>
      <g className={styles.sparks} fill="#ffbc7b">
        <circle cx="28" cy="30" r="2" />
        <circle cx="43" cy="13" r="1.5" />
        <circle cx="77" cy="17" r="2" />
        <path d="m80 36 2-4 2 4-2 4Z" />
      </g>
      <path
        className={styles.leftFoot}
        d="M30 73v10h8v-8"
        fill="none"
        stroke="#d68c72"
        strokeWidth="5"
        strokeLinecap="round"
      />
      <path
        className={styles.rightFoot}
        d="M58 75v8h8V73"
        fill="none"
        stroke="#d68c72"
        strokeWidth="5"
        strokeLinecap="round"
      />
      <g className={styles.body} stroke="#d68c72" strokeWidth="2.5">
        <rect x="49" y="29" width="19" height="17" rx="3" fill={`url(#${iron})`} />
        <path d="M49 31h19" strokeLinecap="round" stroke="#f6aa87" />
        <rect x="21" y="38" width="54" height="39" rx="11" fill={`url(#${iron})`} />
        <rect x="29" y="45" width="38" height="24" rx="7" fill="#29171b" stroke="#c2745c" />
        <circle cx="25" cy="57" r="1" fill="#f6aa87" stroke="none" />
        <circle cx="71" cy="57" r="1" fill="#f6aa87" stroke="none" />
        <FurnaceFace />
      </g>
    </svg>
  );
}

function FurnaceFace(): JSX.Element {
  return (
    <g stroke="#ffba77" strokeLinecap="round">
      <path d="M40 55v2m16-2v2" strokeWidth="3" />
      <path className={styles.smile} d="M44 61q4 4 8 0" fill="none" strokeWidth="2" />
      <path
        className={styles.scowl}
        d="m37 51 7 3m15-3-7 3m-6 9q2-3 4 0"
        fill="none"
        strokeWidth="2"
      />
    </g>
  );
}
