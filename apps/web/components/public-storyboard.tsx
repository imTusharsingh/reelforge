"use client";

import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type JSX,
  type PointerEvent,
  type Ref,
} from "react";
import { Icon } from "./ui/icon";
import styles from "./public-home.module.css";

const scenes = [
  {
    id: "hook",
    name: "Hook",
    title: "What if you took the long way home?",
    stamp: "00:00",
    ridge: "M0 504 70 435 108 467 207 294 266 380 360 320V640H0Z",
  },
  {
    id: "story",
    name: "Story",
    title: "Some roads change what you notice.",
    stamp: "00:10",
    ridge: "M0 392 81 480 141 406 226 489 294 379 360 453V640H0Z",
  },
  {
    id: "final",
    name: "Final cut",
    title: "The long way is worth it.",
    stamp: "00:20",
    ridge: "M0 378 68 432 148 396 213 434 310 336 360 389V640H0Z",
  },
] as const;
type Scene = (typeof scenes)[number];

function trackPointer(event: PointerEvent<HTMLElement>): void {
  if (event.pointerType !== "mouse") return;
  const field = event.currentTarget;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const box = field.getBoundingClientRect();
  if (!box.width || !box.height) return;
  field.style.setProperty("--look-x", `${((event.clientX - box.left) / box.width - 0.5) * 34}px`);
  field.style.setProperty("--look-y", `${((event.clientY - box.top) / box.height - 0.5) * 26}px`);
}

function resetPointer(event: PointerEvent<HTMLElement>): void {
  event.currentTarget.style.removeProperty("--look-x");
  event.currentTarget.style.removeProperty("--look-y");
}

export type PreviewHandle = { play: () => void };

function usePreviewAction(
  controls: Ref<PreviewHandle>,
  start: () => void,
): React.RefObject<HTMLElement | null> {
  const preview = useRef<HTMLElement>(null);
  useImperativeHandle(
    controls,
    () => ({
      play(): void {
        start();
        const figure = preview.current;
        if (!figure) return;
        figure.focus({ preventScroll: true });
        const { top, bottom } = figure.getBoundingClientRect();
        if (top < 0 || bottom > window.innerHeight) {
          const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          figure.scrollIntoView({ behavior: reduce ? "instant" : "smooth", block: "start" });
        }
      },
    }),
    [start],
  );
  return preview;
}

export function StoryboardPreview({ controls }: { controls: Ref<PreviewHandle> }): JSX.Element {
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const scene = scenes[index]!;
  const preview = usePreviewAction(controls, () => {
    setIndex(0);
    setPlaying(true);
  });
  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => {
      if (index === scenes.length - 1) setPlaying(false);
      else setIndex(index + 1);
    }, 1900);
    return (): void => window.clearTimeout(timer);
  }, [index, playing]);
  const togglePlayback = (): void => {
    if (!playing && index === scenes.length - 1) setIndex(0);
    setPlaying(!playing);
  };
  return (
    <figure
      id="public-preview"
      ref={preview}
      tabIndex={-1}
      className={styles.preview}
      onPointerMove={trackPointer}
      onPointerLeave={resetPointer}
      aria-label="Interactive Short editor demo"
    >
      <EditorHeader />
      <EditorStage scene={scene} playing={playing} />
      <div className={styles.edit}>
        <div className={styles.editHeader}>
          <button className={styles.play} type="button" onClick={togglePlayback}>
            <Icon name={playing ? "pause" : "play"} />
            {playing ? "Pause demo" : "Play demo"}
          </button>
          <span className={styles.time}>{scene.stamp} / 00:30</span>
        </div>
        <DemoTimeline
          index={index}
          choose={(position) => {
            setPlaying(false);
            setIndex(position);
          }}
        />
        <span className={styles.visuallyHidden} role="status">
          {scene.title}
        </span>
      </div>
    </figure>
  );
}

function DemoTimeline({
  index,
  choose,
}: {
  index: number;
  choose: (index: number) => void;
}): JSX.Element {
  return (
    <div className={styles.timeline} role="group" aria-label="Storyboard scenes">
      {scenes.map((item, position) => (
        <button
          key={item.id}
          className={styles.clip}
          type="button"
          aria-pressed={index === position}
          data-cut={item.id}
          onClick={() => choose(position)}
        >
          <span className={styles.clipNumber} aria-hidden="true">{`0${position + 1}`}</span>
          {item.name}
        </button>
      ))}
    </div>
  );
}

function EditorHeader(): JSX.Element {
  return (
    <figcaption className={styles.previewHeader}>
      <span>
        <Icon name="film" /> Preview studio
      </span>
      <span className={styles.demoBadge}>Interactive demo</span>
    </figcaption>
  );
}

function EditorStage({ scene, playing }: { scene: Scene; playing: boolean }): JSX.Element {
  return (
    <div className={styles.stage}>
      <div className={styles.stageGrid} aria-hidden="true" />
      <span className={styles.stageMeta} aria-hidden="true">
        VERTICAL
        <br />
        9:16
      </span>
      <div className={styles.floatingTrack} aria-hidden="true">
        <span>VOICEOVER</span>
        <span className={styles.waveform} />
      </div>
      <SceneFrame key={scene.id} scene={scene} playing={playing} />
      <div className={styles.ccLabel} aria-hidden="true">
        <span>CC</span> Captions
      </div>
    </div>
  );
}

function SceneFrame({ scene, playing }: { scene: Scene; playing: boolean }): JSX.Element {
  return (
    <div className={styles.video} data-scene={scene.id} data-playing={playing} aria-hidden="true">
      <svg viewBox="0 0 360 640" className={styles.art} preserveAspectRatio="xMidYMid slice">
        <path
          className={styles.ridgeBack}
          d="M0 341 55 300 130 371 230 247 298 302 360 238V640H0Z"
        />
        <path className={styles.ridgeFront} d={scene.ridge} />
        <path
          className={styles.road}
          d="M131 650c104-105 165-151 137-180-13-14-86-10-79-34 4-12 27-25 50-38"
        />
      </svg>
      <span className={styles.frameTag}>
        <i /> IN FRAME
      </span>
      <div className={styles.frameCopy}>
        <span>THE LONG WAY</span>
        <b>{scene.title}</b>
      </div>
    </div>
  );
}
