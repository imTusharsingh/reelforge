"use client";

import { useState, type JSX, type PointerEvent } from "react";
import { Icon } from "./ui/icon";
import styles from "./public-home.module.css";

const scenes = [
  { id: "orbit", name: "Orbit", title: "Beyond the clouds", time: "0:00", icon: "film" },
  { id: "signal", name: "Signal", title: "A signal in the dark", time: "0:10", icon: "play" },
  { id: "eclipse", name: "Eclipse", title: "Into the eclipse", time: "0:20", icon: "review" },
] as const;
type Scene = (typeof scenes)[number];

function moveField(event: PointerEvent<HTMLElement>): void {
  if (event.pointerType !== "mouse") return;
  const field = event.currentTarget;
  const box = field.getBoundingClientRect();
  field.style.setProperty("--orbit-x", `${((event.clientX - box.left) / box.width - 0.5) * 24}px`);
  field.style.setProperty("--orbit-y", `${((event.clientY - box.top) / box.height - 0.5) * 20}px`);
}

function resetField(event: PointerEvent<HTMLElement>): void {
  event.currentTarget.style.removeProperty("--orbit-x");
  event.currentTarget.style.removeProperty("--orbit-y");
}

export function StoryboardPreview(): JSX.Element {
  const [scene, setScene] = useState<Scene>(scenes[0]);
  return (
    <figure className={styles.preview} onPointerMove={moveField} onPointerLeave={resetField}>
      <figcaption>
        <span>Interactive storyboard</span>
        <span>9:16 · 0:30</span>
      </figcaption>
      <div className={styles.previewBody}>
        <SceneFrame key={scene.id} scene={scene} />
        <div className={styles.edit} role="group" aria-label="Storyboard scenes">
          <p className={styles.trackHeading}>Explore the cut</p>
          {scenes.map((item) => (
            <button
              key={item.id}
              className={styles.track}
              type="button"
              aria-pressed={scene.id === item.id}
              onClick={() => setScene(item)}
            >
              <Icon name={item.icon} />
              <span>{item.name}</span>
              <span className={styles.time} aria-hidden="true">
                {item.time}
              </span>
            </button>
          ))}
        </div>
      </div>
      <p className={styles.sceneStatus} aria-live="polite">
        {scene.title}
      </p>
    </figure>
  );
}

function SceneFrame({ scene }: { scene: Scene }): JSX.Element {
  return (
    <div className={styles.video} data-scene={scene.id} aria-hidden="true">
      <div className={styles.starLayer} />
      <div className={styles.world}>
        <span className={styles.planet} />
        <span className={styles.orbit} />
        <span className={styles.horizon} />
      </div>
      <div className={styles.debris}>
        {[0, 1, 2, 3, 4].map((rock) => (
          <svg key={rock} viewBox="0 0 40 34" className={styles.asteroid} aria-hidden="true">
            <path d="M2 17 9 6 24 1 36 10 39 25 27 33 10 29Z" fill="currentColor" />
            <path d="m9 6 16 6 11-2L24 1Zm16 6 2 21 12-8-3-15Z" fill="#000" opacity=".32" />
            <path d="m2 17 23-5-15 17Z" fill="#fff" opacity=".16" />
          </svg>
        ))}
      </div>
      <span className={styles.frameTitle}>{scene.title}</span>
    </div>
  );
}
