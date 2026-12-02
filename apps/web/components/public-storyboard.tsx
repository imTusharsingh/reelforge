"use client";

import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Dispatch,
  type JSX,
  type PointerEvent,
  type Ref,
  type SetStateAction,
} from "react";
import { Icon } from "./ui/icon";
import { StoryboardArt } from "./public-storyboard-art";
import {
  storyboardExamples,
  type StoryboardExample,
  type StoryboardScene,
} from "./public-storyboard-examples";
import styles from "./public-home.module.css";

export type { StoryboardExample } from "./public-storyboard-examples";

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

export function StoryboardPreview({
  controls,
  example = "story",
}: {
  controls: Ref<PreviewHandle>;
  example?: StoryboardExample;
}): JSX.Element {
  return <StoryboardPlayer key={example} controls={controls} example={example} />;
}

function usePlaybackTicker(
  index: number,
  sceneCount: number,
  playing: boolean,
  setIndex: Dispatch<SetStateAction<number>>,
  setPlaying: Dispatch<SetStateAction<boolean>>,
): void {
  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => {
      if (index === sceneCount - 1) setPlaying(false);
      else setIndex(index + 1);
    }, 1900);
    return (): void => window.clearTimeout(timer);
  }, [index, playing, sceneCount, setIndex, setPlaying]);
}

function StoryboardPlayer({
  controls,
  example,
}: {
  controls: Ref<PreviewHandle>;
  example: StoryboardExample;
}): JSX.Element {
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const { scenes, title } = storyboardExamples[example];
  const scene = scenes[index]!;
  const preview = usePreviewAction(controls, () => {
    setIndex(0);
    setPlaying(true);
  });
  usePlaybackTicker(index, scenes.length, playing, setIndex, setPlaying);
  const togglePlayback = (): void => {
    if (!playing && index === scenes.length - 1) setIndex(0);
    setPlaying(!playing);
  };
  return (
    <figure
      id="public-preview"
      data-example={example}
      ref={preview}
      tabIndex={-1}
      className={styles.preview}
      onPointerMove={trackPointer}
      onPointerLeave={resetPointer}
      aria-label="Interactive Short editor demo"
    >
      <EditorHeader title={title} />
      <EditorStage example={example} title={title} scene={scene} playing={playing} />
      <div className={styles.edit}>
        <div className={styles.editHeader}>
          <button className={styles.play} type="button" onClick={togglePlayback}>
            <Icon name={playing ? "pause" : "play"} />
            {playing ? "Pause demo" : "Play demo"}
          </button>
          <span className={styles.time}>{scene.stamp} / 00:30</span>
        </div>
        <DemoTimeline
          scenes={scenes}
          index={index}
          choose={(position) => {
            setPlaying(false);
            setIndex(position);
          }}
        />
        <span className={styles.visuallyHidden} role="status">
          {title}: {scene.title}
        </span>
      </div>
    </figure>
  );
}

function DemoTimeline({
  scenes,
  index,
  choose,
}: {
  scenes: readonly StoryboardScene[];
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

function EditorHeader({ title }: { title: string }): JSX.Element {
  return (
    <figcaption className={styles.previewHeader}>
      <span>
        <Icon name="film" /> <span data-storyboard-title="">{title}</span>
      </span>
      <span className={styles.demoBadge}>Interactive demo</span>
    </figcaption>
  );
}

interface SceneFrameProps {
  example: StoryboardExample;
  title: string;
  scene: StoryboardScene;
  playing: boolean;
}

function EditorStage({ example, title, scene, playing }: SceneFrameProps): JSX.Element {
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
      <SceneFrame key={scene.id} example={example} title={title} scene={scene} playing={playing} />
      <div className={styles.ccLabel} aria-hidden="true">
        <span>CC</span> Captions
      </div>
    </div>
  );
}

function SceneFrame({ example, title, scene, playing }: SceneFrameProps): JSX.Element {
  return (
    <div className={styles.video} data-scene={scene.id} data-playing={playing} aria-hidden="true">
      <StoryboardArt example={example} scene={scene.id} />
      <span className={styles.frameTag}>
        <i /> IN FRAME
      </span>
      <div className={styles.frameCopy}>
        <span>{title.toUpperCase()}</span>
        <b>{scene.title}</b>
      </div>
    </div>
  );
}
