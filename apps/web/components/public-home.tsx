import Link from "next/link";
import type { JSX } from "react";
import { Icon } from "./ui/icon";
import { BrandLogo } from "./brand-logo";
import { StoryboardPreview } from "./public-storyboard";
import styles from "./public-home.module.css";

const steps = [
  {
    title: "Set the direction",
    text: "Save a channel brief to guide your topics, style and budget.",
  },
  {
    title: "Review the Short",
    text: "Check the finished cut, listen to the narration and approve when it’s ready.",
  },
  {
    title: "Plan delivery",
    text: "Export the approved Short or use your available YouTube publishing options.",
  },
];

export function PublicHome(): JSX.Element {
  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <BrandLogo />
        <Link className="rf-button rf-button--secondary" href="/sign-in">
          Sign in
        </Link>
      </header>
      <main className={styles.main}>
        <section className={styles.hero} aria-labelledby="public-home-heading">
          <div className={styles.copy}>
            <p className={styles.kicker}>
              <Icon name="film" /> The AI studio for YouTube Shorts
            </p>
            <h1 id="public-home-heading">
              Make ideas <em>move.</em>
            </h1>
            <p className={styles.intro}>
              Turn a channel brief into a full-motion Short with narration, music, and captions. You
              set the budget. You approve the cut.
            </p>
            <div className={styles.actions}>
              <Link className="rf-button" href="/create-account">
                Create an account
              </Link>
              <a className="rf-button rf-button--secondary" href="#public-preview">
                <Icon name="play" /> Explore the demo
              </a>
            </div>
            <p className={styles.note}>
              <Icon name="check" /> Preview the cut before it goes live.
            </p>
          </div>
          <StoryboardPreview />
        </section>
        <section className={styles.workflow} aria-labelledby="public-workflow-heading">
          <h2 id="public-workflow-heading">From first frame to final cut.</h2>
          <ol>
            {steps.map(({ title, text }, index) => (
              <li key={title}>
                <span className={styles.stepNumber} aria-hidden="true">{`0${index + 1}`}</span>
                <div>
                  <h3>{title}</h3>
                  <p>{text}</p>
                </div>
              </li>
            ))}
          </ol>
        </section>
      </main>
    </div>
  );
}
