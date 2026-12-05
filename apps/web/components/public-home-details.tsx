import Link from "next/link";
import type { JSX } from "react";
import { BrandLogo } from "./brand-logo";
import { Icon, type IconName } from "./ui/icon";
import { PublicHomeCard } from "./public-home-card";
import { PublicHomeWorkflow } from "./public-home-workflow";
import type { StoryboardExample } from "./public-storyboard";
import styles from "./public-home-details.module.css";

const anchors = [
  { id: "workflow", label: "How it works" },
  { id: "creator-controls", label: "Creator controls" },
  { id: "questions", label: "FAQ" },
];

const features: { icon: IconName; title: string; text: string }[] = [
  {
    icon: "film",
    title: "A vertical cut, with sound and captions",
    text: "Get a 9:16 MP4 with full-motion visuals, narration, music, and captions burned into the cut.",
  },
  {
    icon: "settings",
    title: "A budget you set before generating",
    text: "Check the estimate before you queue a Short, then see how the run’s spend compares with your budget.",
  },
  {
    icon: "review",
    title: "The final say stays with you",
    text: "Watch the cut before it goes anywhere. Approving it never publishes it automatically.",
  },
];

const controls = [
  {
    title: "See where the budget went",
    text: "Track usage at the run and workspace levels without hunting through provider dashboards.",
  },
  {
    title: "Use your own provider keys",
    text: "Workspace owners manage Gemini and optional xAI credentials in Settings. The public demo doesn’t use them.",
  },
  {
    title: "Rehearse publishing",
    text: "Try the scheduling flow in dry-run mode without uploading anything to YouTube.",
  },
];

const ideas = [
  {
    id: "explain",
    tag: "01 / Explain",
    title: "Where do shadows go?",
    text: "Open with a question and use a simple visual to show the answer.",
  },
  {
    id: "story",
    tag: "02 / Tell a story",
    title: "The long way",
    text: "Build a three-beat story: an unexpected turn, what the character finds, and why it matters.",
  },
  {
    id: "series",
    tag: "03 / Build a series",
    title: "One-minute desk reset",
    text: "Share one useful tip per episode without reinventing the format each time.",
  },
] as const;

export type HomeExample = StoryboardExample;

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
      <div className={styles.delivery}>
        <ShortCover />
        <ul className={`${styles.cards} ${styles.deliverables}`}>
          {features.map(({ icon, title, text }) => (
            <PublicHomeCard key={title}>
              <span className={styles.icon}>
                <Icon name={icon} />
              </span>
              <div>
                <h3>{title}</h3>
                <p>{text}</p>
              </div>
            </PublicHomeCard>
          ))}
        </ul>
      </div>
    </section>
  );
}

function ShortCover(): JSX.Element {
  return (
    <figure className={styles.shortExport} aria-label="Illustration of a vertical Short export">
      <div className={styles.shortFrame} aria-hidden="true">
        <span className={styles.shortTop}>
          REELFURNACE <span>9:16</span>
        </span>
        <svg viewBox="0 0 180 320" preserveAspectRatio="xMidYMid slice" className={styles.shortArt}>
          <circle cx="136" cy="93" r="39" fill="#f29a68" />
          <path d="M0 210 58 112l27 59 30-42 65 91v100H0Z" fill="#3b2c4e" />
          <path d="M0 242 31 185l37 31 27-16 39 9 46-42v153H0Z" fill="#292137" />
          <path
            d="M70 327c-8-40 31-49 41-66s-50-17-22-34l22-16"
            fill="none"
            stroke="#e29668"
            strokeWidth="2"
            strokeDasharray="4 4"
          />
        </svg>
        <span className={styles.shortCaption}>Every great Short starts with a direction.</span>
      </div>
      <figcaption>
        <span>FINAL CUT</span> Vertical MP4
      </figcaption>
    </figure>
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

export function PublicHomeExamples({
  selected,
  onSelect,
}: {
  selected: HomeExample;
  onSelect: (example: HomeExample) => void;
}): JSX.Element {
  return (
    <section className={styles.section} aria-labelledby="ideas-title">
      <p className={styles.kicker}>Three ways to begin</p>
      <h2 id="ideas-title">What could you make first?</h2>
      <p>Choose a sample to load it in the edit bay. No account or AI credits needed.</p>
      <ul className={`${styles.cards} ${styles.ideas}`}>
        {ideas.map(({ id, tag, title, text }) => (
          <PublicHomeCard key={title}>
            <p className={styles.kicker}>{tag}</p>
            <h3>{title}</h3>
            <p>{text}</p>
            <button
              type="button"
              data-example-choice={id}
              className={styles.exampleButton}
              aria-label={`${selected === id ? "Loaded in edit bay" : "Load in edit bay"}: ${title}`}
              aria-pressed={selected === id}
              onClick={() => onSelect(id)}
            >
              <Icon name="play" /> {selected === id ? "Loaded in edit bay" : "Load in edit bay"}
            </button>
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
      <PublicHomeWorkflow />
      <CreatorControls />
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
      <a href="#public-home-top">Back to top ↑</a>
    </footer>
  );
}
