"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type JSX, type Ref } from "react";
import { Icon } from "./ui/icon";
import { PublicHomeHeader } from "./public-home-header";
import { StoryboardPreview, type PreviewHandle } from "./public-storyboard";
import {
  PublicHomeDetails,
  PublicHomeExamples,
  PublicHomeFooter,
  type HomeExample,
} from "./public-home-details";
import { PublicFurnaceMascot } from "./public-furnace-mascot";
import { PublicHomeTitle } from "./public-home-title";
import { EmberField } from "./public-home-embers";
import styles from "./public-home.module.css";

const mascotPreference = "reelfurnace.home-mascot-hidden";

function useMascotPreference(): [boolean | null, () => void] {
  const [visible, setVisible] = useState<boolean | null>(null);

  useEffect(() => {
    try {
      setVisible(localStorage.getItem(mascotPreference) !== "true");
    } catch {
      setVisible(true);
    }
  }, []);

  function toggle(): void {
    const wasVisible = visible !== false;
    try {
      localStorage.setItem(mascotPreference, String(wasVisible));
    } catch {
      // The toggle still works when storage is unavailable.
    }

    setVisible(!wasVisible);
  }

  return [visible, toggle];
}

export function PublicHome(): JSX.Element {
  const [headlinePaused, setHeadlinePaused] = useState(false);
  const [mascotVisible, toggleMascot] = useMascotPreference();
  const preview = useRef<PreviewHandle>(null);

  return (
    <div id="public-home-top" className={styles.page}>
      <PublicHomeHeader mascotVisible={mascotVisible ?? true} toggleMascot={toggleMascot} />
      <main>
        <section className={styles.hero} aria-labelledby="public-home-heading">
          <EmberField />
          <div className={styles.copy}>
            <p className={styles.kicker}>
              <Icon name="film" /> The AI studio for YouTube Shorts
            </p>
            <PublicHomeTitle paused={headlinePaused} />
            <p className={styles.intro}>
              Turn a channel brief into a full-motion Short with narration, music, and captions. You
              set the budget. You approve the cut.
            </p>
            <div className={styles.actions}>
              <Link className="rf-button" href="/create-account">
                Create an account
              </Link>
              <button
                className="rf-button rf-button--secondary"
                type="button"
                onClick={() => preview.current?.play()}
              >
                <Icon name="play" /> Explore the demo
              </button>
            </div>
            <div className={styles.heroMeta}>
              <p className={styles.note}>
                <Icon name="check" /> Preview the cut before it goes live.
              </p>
              <button
                className={styles.motionToggle}
                type="button"
                onClick={() => setHeadlinePaused((paused) => !paused)}
                aria-label={headlinePaused ? "Play headline animation" : "Pause headline animation"}
              >
                {headlinePaused ? "Play animation" : "Pause animation"}
              </button>
            </div>
          </div>
          <a className={styles.scrollCue} href="#public-demo">
            <span aria-hidden="true">↓</span> Scroll to the demo
          </a>
        </section>
        <div className={styles.main}>
          <EditBay preview={preview} />
          <PublicHomeDetails />
        </div>
      </main>
      <PublicHomeFooter />
      {mascotVisible !== null && <PublicFurnaceMascot visible={mascotVisible} />}
    </div>
  );
}

function EditBay({ preview }: { preview: Ref<PreviewHandle> }): JSX.Element {
  const [example, setExample] = useState<HomeExample>("story");
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  function selectExample(next: HomeExample): void {
    setExample(next);
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    heading.current?.focus({ preventScroll: true });
    section.current?.scrollIntoView({ behavior: reduce ? "instant" : "smooth", block: "start" });
  }

  return (
    <>
      <section
        ref={section}
        id="public-demo"
        className={styles.demo}
        aria-labelledby="public-demo-heading"
      >
        <div className={styles.demoCopy}>
          <p className={styles.demoKicker}>01 / The edit bay</p>
          <h2 ref={heading} tabIndex={-1} id="public-demo-heading">
            See a Short come together.
          </h2>
          <p>
            Play the illustrated sample, or jump from hook to final cut. See where narration and
            captions fit in the edit without creating an account or using AI credits.
          </p>
        </div>
        <StoryboardPreview controls={preview} example={example} />
      </section>
      <PublicHomeExamples selected={example} onSelect={selectExample} />
    </>
  );
}
