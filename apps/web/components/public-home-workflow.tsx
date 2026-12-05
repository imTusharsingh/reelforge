"use client";

import { useEffect, useRef, type JSX } from "react";
import { Icon, type IconName } from "./ui/icon";
import styles from "./public-home-workflow.module.css";

const frames: ReadonlyArray<{
  id: string;
  title: string;
  icon: IconName;
  input: string;
  output: string;
}> = [
  {
    id: "brief",
    title: "Brief",
    icon: "studio",
    input: "Your topic, audience, and channel voice.",
    output: "A reusable channel brief for this cut and the next.",
  },
  {
    id: "generate",
    title: "Generate",
    icon: "film",
    input: "Your brief, run budget, and provider keys.",
    output: "A vertical cut with motion, narration, music, and captions.",
  },
  {
    id: "review",
    title: "Review",
    icon: "review",
    input: "The cut, Critic notes, and technical checks.",
    output: "Your approval, or a decision to hold the cut.",
  },
  {
    id: "share",
    title: "Share",
    icon: "calendar",
    input: "An approved cut. Approval never publishes it.",
    output: "Download an MP4 or schedule on YouTube when enabled.",
  },
];

function workflowProgress(section: HTMLElement, grid: HTMLOListElement): number {
  const inset = parseFloat(window.getComputedStyle(section).scrollMarginBlockStart) || 0;
  const top = section.getBoundingClientRect().top;
  const laneOffset = grid.getBoundingClientRect().top - top;
  // Finish crossing the desktop rail while it is still below the sticky header.
  const travel =
    window.innerWidth <= 790
      ? Math.max(window.innerHeight * 0.52, grid.offsetHeight - window.innerHeight * 0.28)
      : Math.max(1, laneOffset - 48);
  return Math.max(0, Math.min(1, (inset - top) / travel));
}

function followScroll(section: HTMLElement, grid: HTMLOListElement): () => void {
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const steps = [...grid.querySelectorAll<HTMLElement>("[data-workflow-step]")];
  let frame = 0;
  let prior = -1;
  let priorProgress = -1;

  function paint(): void {
    frame = 0;
    if (motion.matches) return;
    const progress = workflowProgress(section, grid);
    if (progress !== priorProgress) {
      section.style.setProperty("--workflow-progress", String(progress));
      section.dataset.workflowProgress = progress.toFixed(3);
      priorProgress = progress;
    }

    const active = Math.round(progress * (steps.length - 1));
    if (active === prior) return;
    steps[prior]?.removeAttribute("data-workflow-active");
    steps[active]?.setAttribute("data-workflow-active", "");
    prior = active;
  }

  function queue(): void {
    if (!motion.matches && !frame) frame = window.requestAnimationFrame(paint);
  }

  function reset(): void {
    window.cancelAnimationFrame(frame);
    frame = 0;
    steps[prior]?.removeAttribute("data-workflow-active");
    prior = -1;
    priorProgress = -1;
    section.removeAttribute("data-workflow-progress");
    section.style.removeProperty("--workflow-progress");
  }

  function sync(): void {
    if (motion.matches) reset();
    else queue();
  }

  window.addEventListener("scroll", queue, { passive: true });
  window.addEventListener("resize", queue);
  motion.addEventListener("change", sync);
  sync();

  return (): void => {
    reset();
    window.removeEventListener("scroll", queue);
    window.removeEventListener("resize", queue);
    motion.removeEventListener("change", sync);
  };
}

export function PublicHomeWorkflow(): JSX.Element {
  const section = useRef<HTMLElement>(null);
  const grid = useRef<HTMLOListElement>(null);

  useEffect((): (() => void) | undefined => {
    if (section.current && grid.current) return followScroll(section.current, grid.current);
    return undefined;
  }, []);

  return (
    <section
      ref={section}
      id="workflow"
      className={styles.section}
      aria-labelledby="workflow-title"
    >
      <p className={styles.kicker}>How it works / The workflow</p>
      <h2 id="workflow-title">From first frame to final cut.</h2>
      <p className={styles.intro}>
        Four stages, from a channel idea to a Short you decide when to share.
      </p>
      <div className={styles.timeline}>
        <div className={styles.track} aria-hidden="true">
          <span className={styles.trackFill} />
          <span className={styles.playhead} data-workflow-playhead="" />
        </div>
        <ol ref={grid} className={styles.grid} role="list">
          {frames.map(({ id, title, icon, input, output }, index) => (
            <li key={id} className={styles.step} data-workflow-step={id}>
              <span className={styles.tick} aria-hidden="true" />
              <div className={styles.cell}>
                <div className={styles.label}>
                  <Icon name={icon} />
                  <span aria-hidden="true">{`0${index + 1} / 0${frames.length}`}</span>
                </div>
                <h3>{title}</h3>
                <dl className={styles.fields}>
                  <div>
                    <dt>In</dt>
                    <dd>{input}</dd>
                  </div>
                  <div>
                    <dt>Out</dt>
                    <dd>{output}</dd>
                  </div>
                </dl>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
