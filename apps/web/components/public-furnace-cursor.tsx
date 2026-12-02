import { useId, type JSX } from "react";
import styles from "./public-furnace-cursor.module.css";

export function FurnaceCursorFire(): JSX.Element {
  const heat = useId();

  return (
    <span className={styles.fire} data-furnace-cursor-fire="" aria-hidden="true">
      <svg viewBox="0 0 40 43" focusable="false">
        <defs>
          <linearGradient id={heat} x1="0" y1="0" x2="0" y2="1">
            <stop stopColor="#ff773d" />
            <stop offset=".65" stopColor="#ff9c53" />
            <stop offset="1" stopColor="#ffcf80" />
          </linearGradient>
        </defs>
        <g className={styles.flame}>
          <path
            d="M20 34c-8 0-13-5-12-11 .4-3 2-5 4-8 .2 3 1 4 2 5 1-6 5-10 5-15 4 4 5 8 5 12 2-1 3-3 3-5 4 5 6 9 5 13-1 6-5 9-12 9Z"
            fill={`url(#${heat})`}
            stroke="#7c321e"
            strokeWidth=".75"
          />
          <path
            d="M20 32c-5 0-8-4-5-8 1-2 3-4 4-8 2 3 2 5 2 8 1-.5 2-2 3-4 5 7 1 12-4 12Z"
            fill="#ffeabd"
          />
        </g>
        <g className={styles.sparks} fill="#ffb96b" stroke="#87402b" strokeWidth=".4">
          <path d="M9 7l1.5 2.5L9 12 7.5 9.5Z" />
          <circle cx="31" cy="5" r="1.3" />
          <circle cx="34" cy="14" r="1.15" />
        </g>
      </svg>
    </span>
  );
}
