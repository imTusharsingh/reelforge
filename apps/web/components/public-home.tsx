import Link from "next/link";
import type { JSX } from "react";
import { BrandLogo } from "./brand-logo";
import { Icon } from "./ui/icon";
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
            <p className="rf-eyebrow">The creator studio for Shorts</p>
            <h1 id="public-home-heading">From idea to a Short worth sharing.</h1>
            <p className={styles.intro}>
              Bring your channel brief, AI-assisted production and review together. Stay in control
              of what you spend and what you share.
            </p>
            <Link className="rf-button" href="/create-account">
              Create an account
            </Link>
          </div>
          <StoryboardPreview />
        </section>
        <section className={styles.workflow} aria-labelledby="public-workflow-heading">
          <h2 id="public-workflow-heading">An idea in. A reviewed Short out.</h2>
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

function StoryboardPreview(): JSX.Element {
  return (
    <figure className={styles.preview}>
      <figcaption>
        <span>Example storyboard</span>
        <span>9:16 · 0:30</span>
      </figcaption>
      <div className={styles.previewBody} aria-hidden="true">
        <div className={styles.video}>
          <span className={styles.planet} />
          <span className={styles.horizon} />
          <span className={styles.frameTitle}>
            Beyond
            <br />
            the clouds
          </span>
        </div>
        <div className={styles.edit}>
          <p>THE CUT</p>
          <div className={styles.track}>
            <Icon name="film" />
            <span>
              <i />
              <i />
              <i />
            </span>
          </div>
          <div className={styles.track}>
            <Icon name="play" />
            <span>
              <i />
              <i />
            </span>
          </div>
          <div className={styles.track}>
            <Icon name="review" />
            <span>
              <i />
            </span>
          </div>
        </div>
      </div>
    </figure>
  );
}
