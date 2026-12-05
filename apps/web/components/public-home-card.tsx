import type { JSX, PointerEvent, ReactNode } from "react";
import styles from "./public-home-details.module.css";

function resetTilt(card: HTMLElement): void {
  card.style.removeProperty("--card-x");
  card.style.removeProperty("--card-y");
  card.style.removeProperty("--card-scale");
}

function tilt({ pointerType, currentTarget, clientX, clientY }: PointerEvent<HTMLLIElement>): void {
  if (pointerType !== "mouse" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return;
  }

  // Measure the stationary list item, not the surface that is being transformed.
  const { left, top, width, height } = currentTarget.getBoundingClientRect();
  const x = (clientX - left) / width;
  const y = (clientY - top) / height;
  if (x < 0 || x > 1 || y < 0 || y > 1) {
    resetTilt(currentTarget);
    return;
  }

  currentTarget.style.setProperty("--card-x", `${((y - 0.5) * 12).toFixed(2)}deg`);
  currentTarget.style.setProperty("--card-y", `${((0.5 - x) * 12).toFixed(2)}deg`);
  currentTarget.style.setProperty("--card-scale", "1.025");
}

export function PublicHomeCard({ children }: { children: ReactNode }): JSX.Element {
  return (
    <li
      className={styles.tiltCard}
      data-home-card=""
      onPointerEnter={tilt}
      onPointerMove={tilt}
      onPointerLeave={({ currentTarget }) => resetTilt(currentTarget)}
      onPointerCancel={({ currentTarget }) => resetTilt(currentTarget)}
    >
      <div className={styles.cardSurface}>{children}</div>
    </li>
  );
}
