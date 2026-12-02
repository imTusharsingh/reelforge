import Link from "next/link";
import type { JSX } from "react";
import { BrandLogo } from "./brand-logo";
import { Icon, type IconName } from "./ui/icon";
import { PublicHomeCard } from "./public-home-card";
import styles from "./public-home-details.module.css";

const anchors = [
  { id: "workflow", label: "How it works" },
  { id: "creator-controls", label: "Creator controls" },
  { id: "questions", label: "FAQ" },
];

const features: { icon: IconName; title: string; text: string }[] = [
  {
    icon: "film",
    title: "Visuals that move",
    text: "Turn a script and shot plan into full-motion clips for a vertical Short.",
  },
  {
    icon: "play",
    title: "Narration and music",
    text: "Choose a narrator and pace. ReelFurnace produces the voiceover and music for the cut.",
  },
  {
    icon: "studio",
    title: "Captions in sync",
    text: "Captions are timed to the narration and burned into the final video.",
  },
];

const steps = [
  {
    title: "Write the brief",
    text: "Tell the studio who you’re making Shorts for, what you cover, and how your channel should sound.",
  },
  {
    title: "Generate the cut",
    text: "Set a budget and queue a Short. Follow the script, shots, audio, and assembly in the run timeline.",
  },
  {
    title: "Review it",
    text: "Watch the cut, read the Critic’s notes, and decide whether it’s ready. Approving a Short doesn’t publish it.",
  },
  {
    title: "Choose when to share",
    text: "Download the video or schedule it from Studio if your YouTube channel and publishing are set up.",
  },
];

const controls = [
  {
    title: "Keep spend visible",
    text: "Check the estimated spend before queueing and track usage against run and workspace caps.",
  },
  {
    title: "Use your own provider keys",
    text: "Workspace owners manage Gemini and optional xAI credentials in Settings. The public demo doesn’t use them.",
  },
  {
    title: "Review before publishing",
    text: "Approval and publishing are separate. A dry run tests the scheduling flow without uploading to YouTube.",
  },
];

const ideas = [
  {
    tag: "01 / Explain",
    title: "Why does a city sound different at night?",
    text: "Open with the question, then let the narration and visuals explain the answer.",
  },
  {
    tag: "02 / Tell a story",
    title: "The road nobody takes",
    text: "Build a three-beat story: an unexpected turn, what the character finds, and why it matters.",
  },
  {
    tag: "03 / Build a series",
    title: "One useful tip in every Short",
    text: "Save the audience, voice, and style in a reusable channel brief. Change the topic for each episode.",
  },
];

const questions = [
  {
    title: "Can I try ReelFurnace without API keys?",
    text: "Yes. The homepage demo is a sample edit and needs neither an account nor API keys. You can also set up a channel brief before adding keys. To generate a Short, add a Gemini key in Settings. An xAI key is optional.",
  },
  {
    title: "Does generating a Short cost money?",
    text: "AI providers can charge for generation using your configured keys. Check the estimate and set a run budget before you queue. The homepage demo doesn’t call providers.",
  },
  {
    title: "What do I get at the end?",
    text: "A vertical MP4 with generated video, narration, music, and captions burned into the cut. Watch it in Studio before downloading or scheduling it.",
  },
  {
    title: "Will my Short publish as soon as I approve it?",
    text: "No. Approval and scheduling are separate. Live publishing requires a connected YouTube channel and must be enabled. Dry runs do not upload a video.",
  },
  {
    title: "What if a run pauses?",
    text: "Open its timeline to see where it stopped and what needs attention. If Studio offers Resume, use it to continue that run rather than starting over.",
  },
];

export function PublicHomeNav(): JSX.Element {
  return (
    <nav className={styles.nav} aria-label="Homepage">
      {anchors.map(({ id, label }) => (
        <a key={id} href={`#${id}`}>
          {label}
        </a>
      ))}
    </nav>
  );
}

function Production(): JSX.Element {
  return (
    <section className={styles.section} aria-labelledby="production-title">
      <p className={styles.kicker}>The finished Short</p>
      <h2 id="production-title">Picture, sound, and captions in one cut.</h2>
      <p>
        Give ReelFurnace a direction. It handles the production steps while you make the editorial
        decisions.
      </p>
      <ul className={styles.cards}>
        {features.map(({ icon, title, text }) => (
          <PublicHomeCard key={title}>
            <span className={styles.icon}>
              <Icon name={icon} />
            </span>
            <h3>{title}</h3>
            <p>{text}</p>
          </PublicHomeCard>
        ))}
      </ul>
    </section>
  );
}

function Workflow(): JSX.Element {
  return (
    <section id="workflow" className={styles.section} aria-labelledby="workflow-title">
      <p className={styles.kicker}>How it works</p>
      <h2 id="workflow-title">From first frame to final cut.</h2>
      <ol className={styles.steps}>
        {steps.map(({ title, text }, index) => (
          <PublicHomeCard key={title}>
            <span aria-hidden="true">{`0${index + 1}`}</span>
            <h3>{title}</h3>
            <p>{text}</p>
          </PublicHomeCard>
        ))}
      </ol>
    </section>
  );
}

function CreatorControls(): JSX.Element {
  return (
    <section id="creator-controls" className={styles.controlPanel} aria-labelledby="control-title">
      <div>
        <p className={styles.kicker}>You’re the editor</p>
        <h2 id="control-title">Set the budget. Keep the final say.</h2>
        <p>
          Know what you’re queueing, see what happened, and choose what’s ready for your channel.
        </p>
      </div>
      <ul className={styles.checks}>
        {controls.map(({ title, text }) => (
          <li key={title}>
            <span className={styles.icon}>
              <Icon name="check" />
            </span>
            <div>
              <h3>{title}</h3>
              <p>{text}</p>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Ideas(): JSX.Element {
  return (
    <section className={styles.section} aria-labelledby="ideas-title">
      <p className={styles.kicker}>Three ways to begin</p>
      <h2 id="ideas-title">What could you make first?</h2>
      <p>Try one of these directions for your first channel brief.</p>
      <ul className={`${styles.cards} ${styles.ideas}`}>
        {ideas.map(({ tag, title, text }) => (
          <PublicHomeCard key={title}>
            <p className={styles.kicker}>{tag}</p>
            <h3>{title}</h3>
            <p>{text}</p>
          </PublicHomeCard>
        ))}
      </ul>
    </section>
  );
}

function Questions(): JSX.Element {
  return (
    <section
      id="questions"
      className={`${styles.section} ${styles.faq}`}
      aria-labelledby="questions-title"
    >
      <div>
        <p className={styles.kicker}>Good to know</p>
        <h2 id="questions-title">Before you start.</h2>
      </div>
      <div>
        {questions.map(({ title, text }) => (
          <details key={title}>
            <summary>
              {title}
              <Icon name="chevron-down" />
            </summary>
            <p>{text}</p>
          </details>
        ))}
      </div>
    </section>
  );
}

export function PublicHomeDetails(): JSX.Element {
  return (
    <>
      <Production />
      <Workflow />
      <CreatorControls />
      <Ideas />
      <Questions />
      <section className={styles.closing} aria-labelledby="closing-title">
        <p className={styles.kicker}>Your first Short</p>
        <h2 id="closing-title">Start with a brief.</h2>
        <p>
          Pick a topic and create a channel. Add your generation keys when you’re ready to make a
          Short.
        </p>
        <Link className="rf-button" href="/create-account">
          Set up your studio
        </Link>
      </section>
    </>
  );
}

export function PublicHomeFooter(): JSX.Element {
  return (
    <footer className={styles.footer}>
      <BrandLogo />
      <p>A production studio for YouTube Shorts.</p>
      <a href="#public-home-heading">Back to top ↑</a>
    </footer>
  );
}
