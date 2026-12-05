import { useEffect, useState, type JSX } from "react";
import styles from "./public-home.module.css";

const words = ["move.", "speak.", "shine."] as const;

export function PublicHomeTitle({ paused }: { paused: boolean }): JSX.Element {
  const [text, setText] = useState<string>(words[0]);

  useEffect(() => {
    if (paused) return;

    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let timer: number | undefined;
    let word = 0;
    let length: number = words[0].length;
    let deleting = true;

    function tick(): void {
      length += deleting ? -1 : 1;
      setText(words[word]!.slice(0, length));

      if (length === 0) {
        word = (word + 1) % words.length;
        deleting = false;
      } else if (length === words[word]!.length) {
        deleting = true;
        timer = window.setTimeout(tick, 1350);
        return;
      }

      timer = window.setTimeout(tick, deleting ? 45 : 65);
    }

    function sync(): void {
      window.clearTimeout(timer);
      word = 0;
      length = words[0].length;
      deleting = true;
      setText(words[0]);

      if (!motion.matches && !document.hidden) timer = window.setTimeout(tick, 1200);
    }

    sync();
    motion.addEventListener("change", sync);
    document.addEventListener("visibilitychange", sync);

    return (): void => {
      window.clearTimeout(timer);
      motion.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [paused]);

  return (
    <h1 id="public-home-heading" aria-label="Make ideas move.">
      Make ideas{" "}
      <em className={styles.headlineWord} aria-hidden="true">
        {words.map((word) => (
          <span key={word} className={styles.headlineMeasure}>
            {word}
          </span>
        ))}
        <span className={styles.headlineFull}>move.</span>
        <span className={styles.headlineTyped} data-headline-word="">
          {paused ? words[0] : text}
        </span>
      </em>
    </h1>
  );
}
