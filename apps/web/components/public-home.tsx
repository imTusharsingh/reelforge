"use client";

import Link from "next/link";
import { useRef, type JSX, type Ref } from "react";
import { Icon } from "./ui/icon";
import { BrandLogo } from "./brand-logo";
import { StoryboardPreview, type PreviewHandle } from "./public-storyboard";
import { PublicHomeDetails, PublicHomeFooter, PublicHomeNav } from "./public-home-details";
import { EmberField } from "./public-home-embers";
import styles from "./public-home.module.css";

export function PublicHome(): JSX.Element {
  const preview = useRef<PreviewHandle>(null);
  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <BrandLogo />
        <PublicHomeNav />
        <Link className="rf-button rf-button--secondary" href="/sign-in">
          Sign in
        </Link>
      </header>
      <main>
        <section className={styles.hero} aria-labelledby="public-home-heading">
          <EmberField />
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
              <button
                className="rf-button rf-button--secondary"
                type="button"
                onClick={() => preview.current?.play()}
              >
                <Icon name="play" /> Explore the demo
              </button>
            </div>
            <p className={styles.note}>
              <Icon name="check" /> Preview the cut before it goes live.
            </p>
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
    </div>
  );
}

function EditBay({ preview }: { preview: Ref<PreviewHandle> }): JSX.Element {
  return (
    <section id="public-demo" className={styles.demo} aria-labelledby="public-demo-heading">
      <div className={styles.demoCopy}>
        <p className={styles.demoKicker}>01 / The edit bay</p>
        <h2 id="public-demo-heading">See a Short come together.</h2>
        <p>
          Play the sample, or jump from hook to final cut. Explore how the picture, narration, and
          captions fit without creating an account or using AI credits.
        </p>
      </div>
      <StoryboardPreview controls={preview} />
    </section>
  );
}
