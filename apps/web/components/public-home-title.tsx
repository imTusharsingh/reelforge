import { useEffect, useState, type JSX } from "react";
import styles from "./public-home.module.css";

const words = ["move.", "speak.", "shine.", "move."] as const;

export function PublicHomeTitle(): JSX.Element {
  const [text, setText] = useState<string>(words[0]);

  useEffect(() => {
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let timer: number | undefined;
    let word = 0;
    let length: number = words[0].length;
    let deleting = true;

    function tick(): void {
      length += deleting ? -1 : 1;
      setText(words[word]!.slice(0, length));

      if (length === 0) {
        word += 1;
        deleting = false;
      } else if (length === words[word]!.length) {
        if (word === words.length - 1) return;
        deleting = true;
        timer = window.setTimeout(tick, 750);
        return;
      }

      timer = window.setTimeout(tick, deleting ? 45 : 65);
    }

    // Play once, then leave the original headline in place.
    if (!motion.matches) timer = window.setTimeout(tick, 850);
    function stop(): void {
      window.clearTimeout(timer);
      setText(words[0]);
    }

    motion.addEventListener("change", stop);

    return (): void => {
      window.clearTimeout(timer);
      motion.removeEventListener("change", stop);
    };
  }, []);

  return (
    <h1 id="public-home-heading" aria-label="Make ideas move.">
      Make ideas{" "}
      <em className={styles.headlineWord} aria-hidden="true">
        <span className={styles.headlineMeasure}>speak.</span>
        <span className={styles.headlineFull}>move.</span>
        <span className={styles.headlineTyped} data-headline-word="">
          {text}
        </span>
      </em>
    </h1>
  );
}
