"use client";

import Link from "next/link";
import { useRef, type JSX } from "react";
import { Icon } from "./ui/icon";
import { BrandLogo } from "./brand-logo";
import { StoryboardPreview, type PreviewHandle } from "./public-storyboard";
import { PublicHomeDetails, PublicHomeFooter, PublicHomeNav } from "./public-home-details";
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
      <main className={styles.main}>
        <section className={styles.hero} aria-labelledby="public-home-heading">
          <HeroBackdrop />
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
          <StoryboardPreview controls={preview} />
        </section>
        <PublicHomeDetails />
      </main>
      <PublicHomeFooter />
    </div>
  );
}

function HeroBackdrop(): JSX.Element {
  return (
    <div className={styles.heroBackdrop} aria-hidden="true">
      <div className={styles.filmRail} data-hero-rail="first">
        <span>
          <Icon name="film" />
        </span>
        <span />
        <span>
          <Icon name="play" />
        </span>
      </div>
      <div className={styles.filmRail} data-hero-rail="second">
        <span />
        <span>
          <Icon name="film" />
        </span>
        <span />
      </div>
    </div>
  );
}
